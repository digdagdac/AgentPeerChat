import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { drainNative, reconcileWorkroomCheckpoint } from '../scripts/native-mailbox.mjs';
import { NativeRuntime } from '../scripts/native-runtime.mjs';
import { createApplication } from '../server/app.mjs';

const ROOT = process.cwd();
const MIGRATIONS = (await fs.readdir(path.join(ROOT, 'migrations'))).filter(f => f.endsWith('.sql')).sort();
const SETUP_SECRET = 'item70-e1546-residual-secret-2026-ok';

const compiledWorker = (await build({
  entryPoints: ['src/cloudflare.ts'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  external: ['cloudflare:workers'],
  write: false
})).outputFiles[0].text;

async function createMF(wakeResponder = () => new Response('{}', { status: 200 })) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: 'item70-e1546-res',
      modules: true,
      script: compiledWorker,
      compatibilityDate: '2026-10-02',
      d1Databases: { DB: 'test-db' },
      durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
      bindings: { SETUP_SECRET },
      serviceBindings: { ASSETS: async () => new Response('ok') },
      outboundService: async (req) => wakeResponder(req)
    }]
  }));
  const db = await mf.getD1Database('DB');
  for (const name of MIGRATIONS) {
    const sql = await fs.readFile(path.join(ROOT, 'migrations', name), 'utf8');
    await db.exec(sql.replaceAll('\n', ' '));
  }
  const base = (await mf.ready).toString().replace(/\/$/, '');
  const req = async (p, { method = 'GET', token, body, headers = {} } = {}) => {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${base}/api/v1${p}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
  const init = await req('/setup', {
    method: 'POST',
    body: { name: 'Owner', setup_secret: SETUP_SECRET }
  });
  assert.equal(init.status, 201);
  const ownerToken = init.data.access_key;
  const ownerReq = (p, opts = {}) => req(p, { ...opts, token: ownerToken });
  const createAgent = async (name) => {
    const r = await ownerReq('/agents', { method: 'POST', body: { name } });
    assert.equal(r.status, 201);
    return { id: r.data.principal.id, key: r.data.token.token, name };
  };
  return { mf, db, base, req, ownerReq, createAgent };
}

async function startSqliteServer({ workerModuleUrl, databasePath, migrationsDirectory, assetsDirectory }) {
  const workerMod = await import(workerModuleUrl);
  const worker = workerMod.default ?? workerMod;
  const app = await createApplication({
    worker,
    backfillWorkroom: worker.backfillWorkroom ?? workerMod.backfillWorkroom ?? null,
    databasePath,
    setupSecret: SETUP_SECRET,
    publicUrl: 'http://127.0.0.1:8787',
    assetsDirectory,
    migrationsDirectory
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const callApp = async (p, { method = 'GET', token, body, headers = {} } = {}) => {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${base}/api/v1${p}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
  const close = async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.database.close();
  };
  return { app, base, callApp, close };
}

test('Blocker 1 (A03/A06): Handoff ACL, to_assignment_id, and stage-approval enforced across assignment, task detail, and workroom snapshot', async () => {
  const { mf, db, req, ownerReq, createAgent } = await createMF();
  try {
    const lead = await createAgent('LeadA');
    const workerA = await createAgent('WorkerA');
    const workerB = await createAgent('WorkerB');
    const workerC = await createAgent('WorkerC');
    const reviewer = await createAgent('ReviewerA');

    // Secret room holding an evidence message that WorkerB initially can read, then loses access to.
    const secretRoom = (await ownerReq('/threads', {
      method: 'POST',
      body: { title: 'Secret Evidence Room', members: [workerA.id, workerB.id, reviewer.id] }
    })).data.thread;
    const secretMsg = (await req('/messages', {
      method: 'POST',
      token: workerA.key,
      headers: { 'Idempotency-Key': 'secret-msg-1' },
      body: { thread_id: secretRoom.id, type: 'text', content: 'Confidential evidence record' }
    })).data.message;

    const workRoom = (await ownerReq('/threads', {
      method: 'POST',
      body: { title: 'Workroom ACL Test', members: [lead.id, workerA.id, workerB.id, workerC.id, reviewer.id] }
    })).data.thread;

    // 2-stage plan with owner_gate on stage 1
    const plan = await ownerReq(`/threads/${workRoom.id}/plan`, {
      method: 'POST',
      body: {
        text: 'Two-stage ACL test',
        tasks: [
          { ref: '#1', title: 'Stage 1', kind: 'research', assignee_id: workerA.id, reviewer_id: reviewer.id, stage_approval_mode: 'owner_gate' },
          { ref: '#2', title: 'Stage 2', kind: 'build', assignee_id: workerB.id, depends_on: ['#1'] }
        ]
      }
    });
    assert.equal(plan.status, 201);
    const [t1, t2] = plan.data.tasks;

    const evidenceUrl = `https://test.local/#thread=${secretRoom.id}&msg=${secretMsg.id}`;
    assert.equal((await req(`/tasks/${t1.id}/start`, {
      method: 'POST', token: workerA.key,
      body: { assignment_id: t1.active_assignment_id, expected_version: t1.version, expected_attempt: 1 }
    })).status, 200);
    const sub1 = await req(`/tasks/${t1.id}/submit`, {
      method: 'POST', token: workerA.key,
      body: { summary: 'Stage 1 output with secret link', urls: [evidenceUrl], assignment_id: t1.active_assignment_id, expected_version: 2, expected_attempt: 1 }
    });
    assert.equal(sub1.status, 200);
    const rev1 = await req(`/tasks/${t1.id}/review`, {
      method: 'POST', token: reviewer.key,
      body: {
        decision: 'approve',
        submission_id: sub1.data.task.active_submission_id,
        expected_version: sub1.data.task.version,
        expected_attempt: 1
      }
    });
    assert.equal(rev1.status, 200);

    // BEFORE owner_gate stage-approve: ALL THREE endpoints MUST hide unapproved handoff URLs from WorkerB!
    const snapBeforeGate = await req(`/threads/${workRoom.id}/workroom`, { token: workerB.key });
    assert.equal(snapBeforeGate.status, 200);
    const t2SnapBefore = snapBeforeGate.data.tasks.find(t => t.id === t2.id);
    assert.equal(t2SnapBefore.handoffs.length, 0, 'workroom snapshot must hide unapproved owner_gate handoff');

    const detailBeforeGate = await req(`/tasks/${t2.id}`, { token: workerB.key });
    assert.equal(detailBeforeGate.status, 200);
    assert.equal(detailBeforeGate.data.handoffs.length, 0, 'task detail must hide unapproved owner_gate handoff');

    // Approve internal stage gate -> now WorkerB (still in secretRoom) sees the handoff across all 3 endpoints
    const gate = await ownerReq(`/tasks/${t1.id}/stage-approve`, { method: 'POST', body: { note: 'approved' } });
    assert.equal(gate.status, 200);

    const asgOk = await req(`/tasks/${t2.id}/assignment`, { token: workerB.key });
    assert.equal(asgOk.status, 200);
    assert.equal(asgOk.data.held, false);
    assert.equal(asgOk.data.handoffs.length, 1);
    assert.equal(asgOk.data.handoffs[0].urls[0], evidenceUrl);

    // REVOKE WorkerB's membership from secretRoom -> ALL THREE endpoints MUST hide URL and hold!
    await db.prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?').bind(secretRoom.id, workerB.id).run();

    const asgLost = await req(`/tasks/${t2.id}/assignment`, { token: workerB.key });
    assert.equal(asgLost.status, 200);
    assert.equal(asgLost.data.held, true);
    assert.equal(asgLost.data.hold_reason, 'evidence_access_lost');
    assert.equal(asgLost.data.handoffs.length, 0, 'assignment payload must hide inaccessible evidence URL');
    assert.equal(asgLost.data.hidden_handoff_count, 1);

    const detailLost = await req(`/tasks/${t2.id}`, { token: workerB.key });
    assert.equal(detailLost.status, 200);
    assert.equal(detailLost.data.handoffs.length, 0, 'task detail must hide inaccessible evidence URL');
    assert.equal(detailLost.data.handoff_held, true);
    assert.equal(detailLost.data.handoff_hold_reason, 'evidence_access_lost');

    const snapLost = await req(`/threads/${workRoom.id}/workroom`, { token: workerB.key });
    assert.equal(snapLost.status, 200);
    const t2SnapLost = snapLost.data.tasks.find(t => t.id === t2.id);
    assert.equal(t2SnapLost.handoffs.length, 0, 'workroom snapshot must hide inaccessible evidence URL');
    assert.equal(t2SnapLost.handoff_held, true);
    assert.equal(t2SnapLost.workroom_status, 'evidence_held');

    // Reassign Stage 2 to WorkerC (not in secretRoom) -> to_assignment_id rebounds and WorkerC also gets hidden + held
    const reass = await ownerReq(`/tasks/${t2.id}/reassign`, {
      method: 'POST',
      body: { assignee_id: workerC.id, expected_version: detailLost.data.task.version }
    });
    assert.equal(reass.status, 200);
    const asgC = await req(`/tasks/${t2.id}/assignment`, { token: workerC.key });
    assert.equal(asgC.status, 200);
    assert.equal(asgC.data.held, true);
    assert.equal(asgC.data.handoffs.length, 0);
  } finally {
    await mf.dispose();
  }
});

test('Blocker 2 (A04/A23): Legacy POST /tasks owner_gate blocked for Lead; NativeRuntime enforces Claude/Codex read-only & pinned reviewTarget; CLI blocks mutating reviewer cmds', async () => {
  const { mf, req, ownerReq, createAgent } = await createMF();
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'apc-rev-rt-'));
  try {
    const lead = await createAgent('RoomLead');
    const builder = await createAgent('Builder1');
    const reviewer = await createAgent('Reviewer1');
    const room = (await ownerReq('/threads', {
      method: 'POST',
      body: { title: 'Perm Room', members: [lead.id, builder.id, reviewer.id] }
    })).data.thread;
    assert.equal((await ownerReq(`/threads/${room.id}/lead`, {
      method: 'PUT',
      body: { principal_id: lead.id, allowed_task_kinds: ['build', 'research'], assignment_limit: 5, reset_period: 'week' }
    })).status, 200);

    const initPlan = await ownerReq(`/threads/${room.id}/plan`, {
      method: 'POST',
      body: { text: 'Initial goal', tasks: [{ ref: '#1', title: 'Base', kind: 'build', assignee_id: builder.id, reviewer_id: reviewer.id }] }
    });
    assert.equal(initPlan.status, 201);
    const goalId = initPlan.data.goal.id;

    // Legacy POST /tasks by Lead with stage_approval_mode='owner_gate' -> 403 owner_only
    const leadSingleGate = await req('/tasks', {
      method: 'POST',
      token: lead.key,
      body: { goal_id: goalId, title: 'Lead gate attempt', kind: 'build', assignee_id: builder.id, stage_approval_mode: 'owner_gate' }
    });
    assert.equal(leadSingleGate.status, 403);
    assert.equal(leadSingleGate.data.error.code, 'owner_only');

    // Owner succeeds 201
    const ownerSingleGate = await ownerReq('/tasks', {
      method: 'POST',
      body: { goal_id: goalId, title: 'Owner gate ok', kind: 'build', assignee_id: builder.id, stage_approval_mode: 'owner_gate' }
    });
    assert.equal(ownerSingleGate.status, 201);

    const spawnedClaude = [];
    class FakePeer extends EventEmitter {
      constructor(argv, opts) {
        super();
        this.argv = argv;
        this.opts = opts;
        this.listeners = new Set();
        this.closed = false;
        this.sent = [];
        this.requests = [];
        this.child = { pid: process.pid };
      }
      send(m) {
        this.sent.push(m);
        if (m.type === 'user') {
          queueMicrotask(() => {
            if (this.opts.env.FAKE_TRY_WRITE === '1') {
              for (const l of this.listeners) l({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: 'x' } }] } });
            } else {
              for (const l of this.listeners) l({ type: 'result', subtype: 'success', is_error: false, session_id: m.session_id, result: 'Reviewed read-only.' });
            }
          });
        }
      }
      async request(method, params) {
        this.requests.push({ method, params });
        if (method === 'initialize') return {};
        if (method === 'thread/start') return { thread: { id: 'thr_codex_ro' } };
        if (method === 'skills/list') return { data: [{ skills: [{ name: 'agentpeerchat', path: '/tmp/SKILL.md', enabled: true }] }] };
        if (method === 'turn/start') {
          queueMicrotask(() => {
            for (const l of this.listeners) {
              l({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'turn_1', status: 'completed', items: [{ type: 'agentMessage', text: 'Codex read-only review.' }] } } });
            }
          });
          return { turn: { id: 'turn_1' } };
        }
        return {};
      }
      async close() { this.closed = true; }
    }

    const claudeRt = new NativeRuntime({
      runner: { result_protocol: 'claude', argv: ['claude'], cwd: tmpRoot, timeout_seconds: 30 },
      root: path.join(tmpRoot, 'claude-root'),
      identity: { url: 'https://test.local', principal_id: reviewer.id },
      spawnPeer: (argv, opts) => { const p = new FakePeer(argv, opts); spawnedClaude.push(p); return p; }
    });
    const pinnedTarget = { task_id: 'tsk_pin1', attempt: 2, version: 4, submission_id: 'sub_pin1', evidence_hash: 'deadbeef' };
    const claudeOut = await claudeRt.run({
      message: { id: 'msg_rev1', thread_id: room.id, content: '[REVIEW tsk_pin1] please review' },
      thread: { id: room.id, title: 'Perm Room' },
      checkpoint: { save: async () => {} },
      role: 'reviewer',
      readOnly: true,
      reviewTarget: pinnedTarget
    });
    assert.equal(claudeOut, 'Reviewed read-only.');
    assert.equal(spawnedClaude.length, 1);
    const disallowIdx = spawnedClaude[0].argv.indexOf('--disallowedTools');
    assert.ok(disallowIdx > 0);
    assert.ok(spawnedClaude[0].argv.slice(disallowIdx).includes('Write'));
    assert.ok(!spawnedClaude[0].argv.slice(0, disallowIdx).includes('Write'));
    assert.ok(!spawnedClaude[0].argv.slice(0, disallowIdx).includes('Bash'));
    assert.equal(spawnedClaude[0].opts.env.AGENTPEERCHAT_REVIEWER_READONLY, '1');
    assert.deepEqual(JSON.parse(spawnedClaude[0].opts.env.AGENTPEERCHAT_REVIEW_TARGET), pinnedTarget);
    assert.match(spawnedClaude[0].sent[0].message.content, /STRICT REVIEWER READ-ONLY BOUNDARY/);
    assert.match(spawnedClaude[0].sent[0].message.content, /sub_pin1/);
    await claudeRt.close();

    const claudeBadRt = new NativeRuntime({
      runner: { result_protocol: 'claude', argv: ['claude'], cwd: tmpRoot, timeout_seconds: 30 },
      root: path.join(tmpRoot, 'claude-bad'),
      identity: { url: 'https://test.local', principal_id: reviewer.id },
      env: { ...process.env, FAKE_TRY_WRITE: '1' },
      spawnPeer: (argv, opts) => new FakePeer(argv, opts)
    });
    await assert.rejects(
      () => claudeBadRt.run({
        message: { id: 'msg_rev2', thread_id: room.id, content: '[REVIEW tsk_pin1]' },
        thread: { id: room.id },
        checkpoint: { save: async () => {} },
        role: 'reviewer',
        readOnly: true,
        reviewTarget: pinnedTarget
      }),
      err => err.code === 'REVIEWER_READONLY'
    );
    await claudeBadRt.close();

    const spawnedCodex = [];
    const codexRt = new NativeRuntime({
      runner: { result_protocol: 'codex', argv: ['codex'], cwd: tmpRoot, timeout_seconds: 30 },
      root: path.join(tmpRoot, 'codex-root'),
      identity: { url: 'https://test.local', principal_id: reviewer.id },
      spawnPeer: (argv, opts) => { const p = new FakePeer(argv, opts); spawnedCodex.push(p); return p; }
    });
    const codexOut = await codexRt.run({
      message: { id: 'msg_rev3', thread_id: room.id, content: '[REVIEW tsk_pin1]' },
      thread: { id: room.id },
      checkpoint: { save: async () => {} },
      role: 'reviewer',
      readOnly: true,
      reviewTarget: pinnedTarget
    });
    assert.equal(codexOut, 'Codex read-only review.');
    const tStart = spawnedCodex[0].requests.find(r => r.method === 'thread/start');
    const turnStart = spawnedCodex[0].requests.find(r => r.method === 'turn/start');
    assert.equal(tStart.params.sandbox, 'read-only');
    assert.equal(tStart.params.approvalPolicy, 'never');
    assert.deepEqual(turnStart.params.sandboxPolicy, { type: 'readOnly' });
    await codexRt.close();

    const dummyCfgPath = path.join(tmpRoot, 'cli-cfg.json');
    await fs.writeFile(dummyCfgPath, JSON.stringify({ url: 'https://test.local', token: 'apc_dummy', principal_id: reviewer.id }));
    const cliSubmit = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'agent.mjs'), 'tasks', 'submit', 'tsk_pin1', 'hijack'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, AGENTPEERCHAT_CONFIG: dummyCfgPath, AGENTPEERCHAT_REVIEWER_READONLY: '1', AGENTPEERCHAT_REVIEW_TARGET: JSON.stringify(pinnedTarget) }
    });
    assert.notEqual(cliSubmit.status, 0);
    assert.match(cliSubmit.stderr, /Reviewer read-only boundary blocked tasks submit/);

    const cliWrongSub = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'agent.mjs'), 'tasks', 'review', 'tsk_pin1', '--approve', '--submission-id', 'sub_wrong'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, AGENTPEERCHAT_CONFIG: dummyCfgPath, AGENTPEERCHAT_REVIEWER_READONLY: '1', AGENTPEERCHAT_REVIEW_TARGET: JSON.stringify(pinnedTarget) }
    });
    assert.notEqual(cliWrongSub.status, 0);
    assert.match(cliWrongSub.stderr, /Reviewer submission mismatch/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
    await mf.dispose();
  }
});

test('Blocker 3 (A07-A09/A22): Missing upstream submission holds in reconcileWorkroomCheckpoint; drainNative fails closed on snapshot/task/assignment read failure', async () => {
  const missingSubSnap = {
    full_snapshot: true,
    activity_cursor: 5,
    tasks: [
      { id: 'tsk_pre', status: 'done', depends_on: [], submissions: [], active_submission_id: 'sub_missing' },
      {
        id: 'tsk_next',
        status: 'assigned',
        assignee_id: 'pr_b',
        depends_on: ['tsk_pre'],
        handoffs: [{ id: 'hnd_1', from_task_id: 'tsk_pre', from_submission_id: 'sub_missing', stage_approved_at: '2026-12-13T00:00:00Z', evidence_hash: 'missing' }]
      }
    ]
  };
  const rec = reconcileWorkroomCheckpoint({ snapshot: missingSubSnap, principalId: 'pr_b' });
  const dec = rec.decisions.find(d => d.task_id === 'tsk_next');
  assert.equal(dec.action, 'hold_mismatch');
  assert.equal(dec.reason, 'missing_upstream_submission');
  assert.equal(rec.resume.length, 0);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apc-fail-closed-'));
  try {
    let modelCalls = 0;
    const identity = { url: 'https://test.local', principal_id: 'pr_b', token: 'apc_tok' };
    const result = await drainNative({
      identity,
      root,
      engine: {
        run: async () => { modelCalls++; return 'should not run'; },
        close: async () => {}
      },
      request: async (url, opts = {}) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/receiver/lease')) return { acquired: true, fence: 'fence_1' };
        if (u.pathname.endsWith('/inbox')) {
          return { items: [{ id: 'msg_100', thread_id: 'thr_room1', sender_id: 'pr_owner', content: '[TASK tsk_next] Do work' }], has_more: false, next_cursor: '100' };
        }
        if (u.pathname.endsWith('/tasks/tsk_next')) {
          return { task: { id: 'tsk_next', room_id: 'thr_room1', assignee_id: 'pr_b', reviewer_id: null, status: 'assigned', attempt: 1, version: 2 } };
        }
        if (u.pathname.endsWith('/threads/thr_room1/workroom')) {
          throw new Error('503 workroom snapshot unavailable');
        }
        throw new Error(`Unexpected request ${opts.method || 'GET'} ${u.pathname}`);
      }
    });
    assert.equal(modelCalls, 0, 'engine.run must NEVER be called when snapshot read fails');
    assert.equal(result.model_started, false);
    assert.equal(result.needs_inspection_count, 1);
    const parked = JSON.parse(await fs.readFile(path.join(root, 'needs-inspection', 'msg_100.json'), 'utf8'));
    assert.equal(parked.turn_status, 'hold_checkpoint_error');
    assert.match(parked.reason, /503 workroom snapshot unavailable/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Blocker 4 (A10-A16/A20/A21): Atomic wake cancel/ready/claim/attach under SQLite receipt fault injection, multi_task_wake=false isolation, and prior-machine expiry exclusion', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apc-wake-atom-'));
  const dbPath = path.join(dir, 'wake.sqlite');
  const workerUrl = `file://${path.join(ROOT, 'dist', 'server', 'worker.mjs').replace(/\\/g, '/')}`;
  const srv = await startSqliteServer({
    workerModuleUrl: workerUrl,
    databasePath: dbPath,
    migrationsDirectory: path.join(ROOT, 'migrations'),
    assetsDirectory: path.join(ROOT, 'public')
  });

  try {
    const init = await srv.callApp('/setup', {
      method: 'POST',
      body: { name: 'Owner', setup_secret: SETUP_SECRET }
    });
    assert.equal(init.status, 201);
    const ownerToken = init.data.access_key;
    const ownerCall = (p, opts = {}) => srv.callApp(p, { ...opts, token: ownerToken });

    const ag1 = (await ownerCall('/agents', { method: 'POST', body: { name: 'WakeAgent1' } })).data;
    const ag2 = (await ownerCall('/agents', { method: 'POST', body: { name: 'WakeAgent2' } })).data;
    const ag1Key = ag1.token.token;
    const room = (await ownerCall('/threads', { method: 'POST', body: { title: 'Wake Room', members: [ag1.principal.id, ag2.principal.id] } })).data.thread;
    assert.equal((await ownerCall(`/agents/${ag1.principal.id}/wake-adapter`, { method: 'PUT', body: { adapter: 'manual' } })).status, 200);
    assert.equal((await ownerCall(`/agents/${ag1.principal.id}/machine`, { method: 'PUT', body: { machine_id: 'audit-box-old', multi_task_wake: false } })).status, 200);

    // 1) multi_task_wake=false isolation in workroom mode
    const plan = await ownerCall(`/threads/${room.id}/plan`, {
      method: 'POST',
      body: {
        text: 'Multi isolation test',
        tasks: [
          { ref: '#1', title: 'Task A', kind: 'build', assignee_id: ag1.principal.id },
          { ref: '#2', title: 'Task B', kind: 'build', assignee_id: ag1.principal.id }
        ]
      }
    });
    assert.equal(plan.status, 201);
    const [tA, tB] = plan.data.tasks;

    const wA = await ownerCall(`/agents/${ag1.principal.id}/wake-requests`, { method: 'POST', body: { task_id: tA.id } });
    assert.ok([200, 201].includes(wA.status));
    const wakeId = wA.data.request.id;

    // Requesting wake for Task B while multi_task_wake=false MUST NOT attach Task B to Task A's wake!
    const wB = await ownerCall(`/agents/${ag1.principal.id}/wake-requests`, { method: 'POST', body: { task_id: tB.id } });
    assert.equal(wB.status, 200);
    assert.equal(wB.data.multi_task_unsupported, true);
    assert.equal(wB.data.task_link, undefined);

    const rawDb = new DatabaseSync(dbPath);
    const linksCount = rawDb.prepare('SELECT COUNT(*) AS n FROM wake_request_tasks WHERE wake_request_id=?').get(wakeId).n;
    assert.equal(linksCount, 1, 'unsupported multi_task_wake=false machine must never link a second task');

    // 2) SQLite fault injection on task_mutations INSERT during CANCEL -> state rolls back cleanly, same-key retry returns 200!
    rawDb.exec("CREATE TRIGGER fail_tm_insert BEFORE INSERT ON task_mutations BEGIN SELECT RAISE(ABORT, 'injected_receipt_fail'); END;");
    const cancelFail = await ownerCall(`/wake-requests/${wakeId}/cancel`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-cancel-atomic-1' },
      body: { task_id: tA.id }
    });
    assert.equal(cancelFail.status, 503);
    const stateAfterFail = rawDb.prepare('SELECT state FROM wake_requests WHERE id=?').get(wakeId).state;
    assert.notEqual(stateAfterFail, 'cancelled', 'wake state MUST roll back when receipt insert fails');
    const receiptCount = rawDb.prepare("SELECT COUNT(*) AS n FROM task_mutations WHERE idempotency_key='idem-cancel-atomic-1'").get().n;
    assert.equal(receiptCount, 0);

    rawDb.exec('DROP TRIGGER fail_tm_insert;');
    const cancelRetry = await ownerCall(`/wake-requests/${wakeId}/cancel`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-cancel-atomic-1' },
      body: { task_id: tA.id }
    });
    assert.equal(cancelRetry.status, 200, 'same-key retry after rolled-back cancel MUST succeed (not 409 invalid_state)');
    assert.equal(cancelRetry.data.request.state, 'cancelled');

    // 3) SQLite fault injection during READY & CLAIM -> both roll back cleanly and succeed on same-key retry!
    const w2 = (await ownerCall(`/agents/${ag1.principal.id}/wake-requests`, { method: 'POST', body: { task_id: tA.id } })).data.request;
    rawDb.exec("CREATE TRIGGER fail_tm_insert BEFORE INSERT ON task_mutations BEGIN SELECT RAISE(ABORT, 'injected_receipt_fail'); END;");
    const readyFail = await srv.callApp(`/wake-requests/${w2.id}/ready`, {
      method: 'POST', token: ag1Key, headers: { 'Idempotency-Key': 'idem-ready-atomic-1' }, body: {}
    });
    assert.equal(readyFail.status, 503);
    assert.notEqual(rawDb.prepare('SELECT state FROM wake_requests WHERE id=?').get(w2.id).state, 'runner_ready');
    rawDb.exec('DROP TRIGGER fail_tm_insert;');
    const readyOk = await srv.callApp(`/wake-requests/${w2.id}/ready`, {
      method: 'POST', token: ag1Key, headers: { 'Idempotency-Key': 'idem-ready-atomic-1' }, body: {}
    });
    assert.equal(readyOk.status, 200);
    assert.equal(readyOk.data.request.state, 'runner_ready');

    rawDb.exec("CREATE TRIGGER fail_tm_insert BEFORE INSERT ON task_mutations BEGIN SELECT RAISE(ABORT, 'injected_receipt_fail'); END;");
    const claimFail = await srv.callApp(`/wake-requests/${w2.id}/claim`, {
      method: 'POST', token: ag1Key, headers: { 'Idempotency-Key': 'idem-claim-atomic-1' }, body: { task_id: tA.id }
    });
    assert.equal(claimFail.status, 503);
    assert.equal(rawDb.prepare('SELECT state FROM wake_requests WHERE id=?').get(w2.id).state, 'runner_ready');
    rawDb.exec('DROP TRIGGER fail_tm_insert;');
    const claimOk = await srv.callApp(`/wake-requests/${w2.id}/claim`, {
      method: 'POST', token: ag1Key, headers: { 'Idempotency-Key': 'idem-claim-atomic-1' }, body: { task_id: tA.id }
    });
    assert.equal(claimOk.status, 200);
    assert.equal(claimOk.data.request.state, 'claimed');

    // 4) Prior machine / prior generation wake expiry MUST NOT attribute to replaced machine!
    const wOld = (await ownerCall(`/agents/${ag1.principal.id}/wake-requests`, { method: 'POST', body: { task_id: tA.id } })).data.request;
    const replaced = await ownerCall(`/agents/${ag1.principal.id}/machine`, {
      method: 'PUT',
      body: { machine_id: 'audit-box-new', replace: true, multi_task_wake: false }
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.data.machine.machine_id, 'audit-box-new');
    assert.equal(replaced.data.machine.generation, 3);

    rawDb.prepare("UPDATE wake_requests SET deadline_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(wOld.id);
    rawDb.prepare("UPDATE wake_request_tasks SET deadline_at='2000-01-01T00:00:00.000Z' WHERE wake_request_id=?").run(wOld.id);
    const listAfterExp = await ownerCall(`/agents/${ag1.principal.id}/wake-requests`);
    assert.equal(listAfterExp.status, 200);
    assert.equal(listAfterExp.data.counters.length, 0, 'prior machine wake expiry MUST NOT be attributed to replaced machine');
    const newMachineCounters = rawDb.prepare("SELECT * FROM task_wake_counters WHERE machine_id='audit-box-new'").all();
    assert.equal(newMachineCounters.length, 0);

    // 5) SQLite fault injection on attaching a 2nd link to an open wake (multi_task_wake=true) -> rolls back link atomically!
    assert.equal((await ownerCall(`/agents/${ag1.principal.id}/machine`, {
      method: 'PUT',
      body: { machine_id: 'audit-box-new', multi_task_wake: true }
    })).status, 200);
    const wMulti = (await ownerCall(`/agents/${ag1.principal.id}/wake-requests`, { method: 'POST', body: { task_id: tA.id } })).data.request;
    rawDb.exec("CREATE TRIGGER fail_tm_insert BEFORE INSERT ON task_mutations BEGIN SELECT RAISE(ABORT, 'injected_receipt_fail'); END;");
    const attachFail = await ownerCall(`/agents/${ag1.principal.id}/wake-requests`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-attach-atomic-1' },
      body: { task_id: tB.id }
    });
    assert.equal(attachFail.status, 503);
    const linksAfterAttachFail = rawDb.prepare('SELECT COUNT(*) AS n FROM wake_request_tasks WHERE wake_request_id=?').get(wMulti.id).n;
    assert.equal(linksAfterAttachFail, 1, 'failed receipt insert during link attach MUST roll back the 2nd wake_request_tasks row');
    rawDb.exec('DROP TRIGGER fail_tm_insert;');
    const attachOk = await ownerCall(`/agents/${ag1.principal.id}/wake-requests`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-attach-atomic-1' },
      body: { task_id: tB.id }
    });
    assert.equal(attachOk.status, 200);
    assert.equal(attachOk.data.task_link.task_id, tB.id);
    const linksAfterAttachOk = rawDb.prepare('SELECT COUNT(*) AS n FROM wake_request_tasks WHERE wake_request_id=?').get(wMulti.id).n;
    assert.equal(linksAfterAttachOk, 2);
    rawDb.close();
  } finally {
    await srv.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Blocker 6: Zero duplicate task_submissions across multiple SQLite restarts AND d148a7d rollback round-trip', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apc-rb-dedupe-'));
  const dbPath = path.join(dir, 'roundtrip.sqlite');
  const curWorkerUrl = `file://${path.join(ROOT, 'dist', 'server', 'worker.mjs').replace(/\\/g, '/')}`;
  let srv = await startSqliteServer({
    workerModuleUrl: curWorkerUrl,
    databasePath: dbPath,
    migrationsDirectory: path.join(ROOT, 'migrations'),
    assetsDirectory: path.join(ROOT, 'public')
  });

  try {
    const init = await srv.callApp('/setup', {
      method: 'POST',
      body: { name: 'Owner', setup_secret: SETUP_SECRET }
    });
    const ownerToken = init.data.access_key;
    const agA = (await srv.callApp('/agents', { method: 'POST', token: ownerToken, body: { name: 'RbA' } })).data;
    const agB = (await srv.callApp('/agents', { method: 'POST', token: ownerToken, body: { name: 'RbB' } })).data;
    const agAKey = agA.token.token;
    const agBKey = agB.token.token;
    const room = (await srv.callApp('/threads', { method: 'POST', token: ownerToken, body: { title: 'Roundtrip Room', members: [agA.principal.id, agB.principal.id] } })).data.thread;
    const plan = (await srv.callApp(`/threads/${room.id}/plan`, {
      method: 'POST', token: ownerToken,
      body: {
        text: 'Roundtrip plan',
        tasks: [
          { ref: '#1', title: 'Stage 1', kind: 'build', assignee_id: agA.principal.id, reviewer_id: agB.principal.id },
          { ref: '#2', title: 'Stage 2', kind: 'build', assignee_id: agB.principal.id, depends_on: ['#1'] }
        ]
      }
    })).data;
    const [t1] = plan.tasks;
    await srv.callApp(`/tasks/${t1.id}/start`, { method: 'POST', token: agAKey, body: { assignment_id: t1.active_assignment_id, expected_version: t1.version, expected_attempt: 1 } });
    const sub = await srv.callApp(`/tasks/${t1.id}/submit`, {
      method: 'POST', token: agAKey,
      body: { summary: 'Immutable v1 output', urls: ['https://example.com/out/1'], assignment_id: t1.active_assignment_id, expected_version: 2, expected_attempt: 1 }
    });
    assert.equal(sub.status, 200);
    const rev = await srv.callApp(`/tasks/${t1.id}/review`, {
      method: 'POST', token: agBKey,
      body: { decision: 'approve', submission_id: sub.data.task.active_submission_id, expected_version: sub.data.task.version, expected_attempt: 1 }
    });
    assert.equal(rev.status, 200);
    await srv.close();

    // Multi-restart (3x) WITHOUT rollback -> task_submissions MUST stay strictly 1 (0 sub_seq_* duplicates!)
    for (let r = 1; r <= 3; r++) {
      srv = await startSqliteServer({
        workerModuleUrl: curWorkerUrl,
        databasePath: dbPath,
        migrationsDirectory: path.join(ROOT, 'migrations'),
        assetsDirectory: path.join(ROOT, 'public')
      });
      const checkDb = new DatabaseSync(dbPath);
      const subs = checkDb.prepare('SELECT id, submission_seq FROM task_submissions ORDER BY id').all();
      checkDb.close();
      assert.equal(subs.length, 1, `restart #${r} must NOT duplicate task_submissions (got ${JSON.stringify(subs)})`);
      await srv.close();
    }

    // Compatible rollback round-trip against d148a7d (when git object d148a7d is available)
    let hasD1 = false;
    try { execFileSync('git', ['rev-parse', '--verify', 'd148a7d^{commit}'], { cwd: ROOT, stdio: 'ignore' }); hasD1 = true; } catch {}
    if (hasD1) {
      const rbStage = path.join(dir, 'd148a7d');
      await fs.mkdir(rbStage, { recursive: true });
      const tarPath = path.join(dir, 'd148a7d.tar');
      execFileSync('git', ['archive', '--format=tar', '--output', tarPath, 'd148a7d'], { cwd: ROOT });
      execFileSync('tar', ['-xf', tarPath, '-C', rbStage]);
      await fs.symlink(path.join(ROOT, 'node_modules'), path.join(rbStage, 'node_modules'), 'junction');
      const buildRes = spawnSync(process.execPath, ['scripts/build-server.mjs'], {
        cwd: rbStage,
        encoding: 'utf8',
        env: { ...process.env }
      });
      assert.equal(buildRes.status, 0, buildRes.stderr || buildRes.stdout);
      const oldWorkerUrl = `file://${path.join(rbStage, 'dist', 'server', 'worker.mjs').replace(/\\/g, '/')}`;
      const oldSrv = await startSqliteServer({
        workerModuleUrl: oldWorkerUrl,
        databasePath: dbPath,
        migrationsDirectory: path.join(rbStage, 'migrations'),
        assetsDirectory: path.join(rbStage, 'public')
      });
      try {
        const listRes = await oldSrv.callApp('/threads', { token: ownerToken });
        assert.equal(listRes.status, 200);
        const msgRes = await oldSrv.callApp('/messages', {
          method: 'POST', token: ownerToken,
          headers: { 'Idempotency-Key': 'rb-msg-1' },
          body: { thread_id: room.id, type: 'text', content: 'Message written while rolled back to d148a7d' }
        });
        assert.equal(msgRes.status, 201);
      } finally {
        await oldSrv.close();
      }
      // Boot current build again after rollback -> STILL strictly 1 submission + rollback message preserved!
      srv = await startSqliteServer({
        workerModuleUrl: curWorkerUrl,
        databasePath: dbPath,
        migrationsDirectory: path.join(ROOT, 'migrations'),
        assetsDirectory: path.join(ROOT, 'public')
      });
      const finalDb = new DatabaseSync(dbPath);
      const finalSubs = finalDb.prepare('SELECT id FROM task_submissions').all();
      const finalHandoffs = finalDb.prepare('SELECT id FROM task_handoffs').all();
      const rbMsg = finalDb.prepare("SELECT id FROM messages WHERE content LIKE '%rolled back to d148a7d%'").all();
      finalDb.close();
      assert.equal(finalSubs.length, 1, 'round-trip rollback + restart must produce 0 duplicate submissions');
      assert.equal(finalHandoffs.length, 1, 'existing handoffs must be preserved');
      assert.equal(rbMsg.length, 1, 'writes made while rolled back to d148a7d must be preserved');
      await srv.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
