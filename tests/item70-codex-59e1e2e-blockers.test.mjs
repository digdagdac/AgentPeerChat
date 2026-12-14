import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { NativeRuntime } from '../scripts/native-runtime.mjs';
import { createWorkroomUI } from '../public/workroom.js';

const ROOT = process.cwd();
const MIGRATIONS = (await fs.readdir(path.join(ROOT, 'migrations'))).filter(f => f.endsWith('.sql')).sort();
const SETUP_SECRET = 'item70-codex-59e1e2e-blockers-secret-ok';

const compiledWorker = (await build({
  entryPoints: ['src/cloudflare.ts'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  external: ['cloudflare:workers'],
  write: false,
})).outputFiles[0].text;

async function createMF() {
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: 'item70-59e1e2e-blockers',
      modules: true,
      script: compiledWorker,
      compatibilityDate: '2026-10-02',
      d1Databases: { DB: 'test-db' },
      durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
      bindings: { SETUP_SECRET },
      serviceBindings: { ASSETS: async () => new Response('ok') },
      outboundService: async () => new Response('{}', { status: 200 })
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
    if (method !== 'GET' && !h['Idempotency-Key']) h['Idempotency-Key'] = crypto.randomUUID();
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${base}/api/v1${p}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  const setup = await req('/setup', { method: 'POST', body: { name: 'Owner', setup_secret: SETUP_SECRET } });
  assert.equal(setup.status, 201);
  const owner = { id: setup.json.principal.id, token: setup.json.access_key };
  const addAgent = async (name) => {
    const r = await req('/agents', { method: 'POST', token: owner.token, body: { name } });
    assert.equal(r.status, 201);
    return { id: r.json.principal.id, token: r.json.token.token };
  };
  return { mf, db, req, owner, addAgent };
}

function makeFakeDOM() {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.type = '';
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.checked = false;
      this.placeholder = '';
      this.title = '';
      this.style = {};
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this.listeners = new Map();
      this.classList = {
        toggle: (cls, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          if (force === undefined) { if (set.has(cls)) set.delete(cls); else set.add(cls); }
          else if (force) set.add(cls);
          else set.delete(cls);
          this.className = [...set].join(' ');
        },
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = [...set].join(' ');
        }
      };
    }
    get childNodes() { return this.children; }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        this.children.push(typeof n === 'string' ? { nodeType: 3, textContent: n } : n);
      }
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      if (this.disabled) return;
      for (const fn of this.listeners.get('click') || []) fn({ target: this, preventDefault() {} });
    }
    focus() {}
    closest() { return null; }
    get innerText() {
      const walk = (n) => {
        if (!n) return '';
        if (n.nodeType === 3) return n.textContent || '';
        const own = n.textContent || '';
        const kids = (n.children || []).map(walk).filter(Boolean).join('\n');
        return [own, kids].filter(Boolean).join('\n');
      };
      return walk(this);
    }
    querySelectorAll(sel) {
      const out = [];
      const match = (el) => {
        if (!el || el.nodeType === 3) return false;
        const mAttrVal = /^\[data-([a-z0-9-]+)="([^"]+)"\]$/.exec(sel);
        if (mAttrVal) {
          const camel = mAttrVal[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          return String(el.dataset?.[camel]) === mAttrVal[2];
        }
        const mAttr = /^\[data-([a-z0-9-]+)\]$/.exec(sel);
        if (mAttr) {
          const camel = mAttr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          return el.dataset?.[camel] !== undefined;
        }
        if (sel === 'button') return el.tagName === 'BUTTON';
        if (sel === 'pre') return el.tagName === 'PRE';
        return false;
      };
      const walk = (node) => {
        for (const c of node.children || []) {
          if (match(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  globalThis.document = { createElement: tag => new FakeEl(tag) };
  globalThis.window = { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  const makeRefs = () => ({
    pipeline: new FakeEl('div'),
    tabs: new FakeEl('div'),
    nonTransitionHint: new FakeEl('div'),
    panel: new FakeEl('aside'),
    managePane: new FakeEl('div'),
    messageList: new FakeEl('div'),
    composeForm: new FakeEl('form'),
    replyLimit: new FakeEl('div'),
    roomWork: new FakeEl('div'),
    jumpLatest: new FakeEl('button'),
    artifactsPane: new FakeEl('div'),
    activityPane: new FakeEl('div'),
    mobileAlert: new FakeEl('div')
  });
  const restore = () => {
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
  };
  return { makeRefs, restore };
}

test('Blocker 1 (59e1e2e): task detail events and workroom activity filter inaccessible submission URLs', async () => {
  const { mf, req, owner, addAgent } = await createMF();
  try {
    const author = await addAgent('Author');
    const peer = await addAgent('Peer');

    const secretRoom = (await req('/threads', {
      method: 'POST', token: owner.token, body: { title: 'Private Secret Room', members: [author.id] }
    })).json.thread;
    const workRoom = (await req('/threads', {
      method: 'POST', token: owner.token, body: { title: 'Shared Workroom', members: [author.id, peer.id] }
    })).json.thread;

    const plan = await req(`/threads/${workRoom.id}/plan`, {
      method: 'POST',
      token: owner.token,
      body: {
        text: 'Submit evidence with private and public links',
        tasks: [{ ref: '#1', title: 'Step 1', kind: 'build', assignee_id: author.id, reviewer_id: peer.id }]
      }
    });
    assert.equal(plan.status, 201);
    const task0 = plan.json.tasks[0];
    const taskId = task0.id;

    const started = await req(`/tasks/${taskId}/start`, {
      method: 'POST',
      token: author.token,
      body: { expected_version: task0.version, expected_attempt: task0.attempt, assignment_id: task0.active_assignment_id }
    });
    assert.equal(started.status, 200);

    const publicUrl = 'https://example.com/public-evidence';
    const secretUrl = `https://app.local/#thread=${secretRoom.id}`;
    const unknownApiUrl = '/api/v1/internal-secret';
    const submitted = await req(`/tasks/${taskId}/submit`, {
      method: 'POST',
      token: author.token,
      body: {
        summary: 'Done with links',
        urls: [publicUrl, secretUrl, unknownApiUrl],
        expected_version: started.json.task.version,
        expected_attempt: started.json.task.attempt,
        assignment_id: started.json.task.active_assignment_id
      }
    });
    assert.equal(submitted.status, 200);

    // Owner still sees valid private thread link (and public link), unknown internal API path filtered
    const ownerDetail = await req(`/tasks/${taskId}`, { token: owner.token });
    assert.equal(ownerDetail.status, 200);
    const ownerSubEv = ownerDetail.json.events.find(e => e.kind === 'submitted');
    assert.ok(ownerSubEv?.data?.urls?.includes(publicUrl));
    assert.ok(ownerSubEv?.data?.urls?.includes(secretUrl));

    // Peer (not a member of secretRoom) must NOT receive secretUrl or unknownApiUrl in GET /tasks/:id events
    const peerDetail = await req(`/tasks/${taskId}`, { token: peer.token });
    assert.equal(peerDetail.status, 200);
    const peerSubEv = peerDetail.json.events.find(e => e.kind === 'submitted');
    assert.ok(peerSubEv, 'submitted event should exist');
    assert.deepEqual(peerSubEv.data.urls, [publicUrl], `GET /tasks/:id event leaked unauthorized URLs: ${JSON.stringify(peerSubEv.data.urls)}`);
    assert.equal(peerSubEv.data.evidence_hidden_count, 2);

    // Peer must NOT receive secretUrl or unknownApiUrl in GET /threads/:id/workroom activity
    const peerWorkroom = await req(`/threads/${workRoom.id}/workroom`, { token: peer.token });
    assert.equal(peerWorkroom.status, 200);
    const peerActEv = peerWorkroom.json.activity.find(e => e.kind === 'submitted' && e.task_id === taskId);
    assert.ok(peerActEv, 'submitted activity event should exist');
    assert.deepEqual(peerActEv.data.urls, [publicUrl], `workroom activity leaked unauthorized URLs: ${JSON.stringify(peerActEv.data.urls)}`);
    assert.equal(peerActEv.data.evidence_hidden_count, 2);
  } finally {
    await mf.dispose();
  }
});

test('Blocker 2 (59e1e2e): reused native reviewer refreshes pinned target per turn while enforcing read-only and mismatch rejection', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'apc-b2-rev-'));
  const receivedReviews = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      receivedReviews.push({ url: req.url, method: req.method, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reviewed: req.url }));
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const cfgPath = path.join(tmpRoot, 'reviewer-cfg.json');
  await fs.writeFile(cfgPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'apc_tok_rev', principal_id: 'agt_rev' }));

  const spawnedPeers = [];
  let nextPid = 91000;
  class FakeCodexPeer {
    constructor(argv, opts) {
      this.argv = argv;
      this.opts = opts;
      this.closed = false;
      this.listeners = new Set();
      this.requests = [];
      this.child = { pid: nextPid++ };
      this.turnResults = [];
    }
    send() {}
    async request(method, params) {
      this.requests.push({ method, params });
      if (method === 'initialize') return { ok: true };
      if (method === 'thread/start') return { thread: { id: 'codex_rev_thr_1' } };
      if (method === 'thread/resume') return { thread: { id: params.threadId } };
      if (method === 'thread/read') return { thread: { turns: [] } };
      if (method === 'skills/list') return { data: [{ skills: [{ name: 'agentpeerchat', enabled: true, path: '/fake/SKILL.md' }] }] };
      if (method === 'turn/start') {
        const promptText = params.input.find(x => x.type === 'text')?.text || '';
        const m = /pinned to this exact submission target: (\{[^\n]+\})/.exec(promptText);
        const promptTarget = m ? JSON.parse(m[1]) : null;
        const runCli = (args, env) => new Promise((resolve) => {
          const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
          let stdout = '', stderr = '';
          child.stdout.on('data', d => { stdout += d.toString('utf8'); });
          child.stderr.on('data', d => { stderr += d.toString('utf8'); });
          child.on('close', status => resolve({ status, stdout, stderr }));
        });
        // Simulate the reviewer agent running the real agentpeerchat CLI inside the peer's environment
        const goodCli = await runCli(
          [path.join(ROOT, 'scripts', 'agent.mjs'), 'tasks', 'review', promptTarget.task_id, '--approve', '--submission-id', promptTarget.submission_id],
          { ...this.opts.env, AGENTPEERCHAT_CONFIG: cfgPath }
        );
        // Also try reviewing a genuinely wrong task ID to confirm mismatch rejection remains enforced
        const wrongTaskId = promptTarget.task_id === 'tsk_first' ? 'tsk_second' : 'tsk_first';
        const badCli = await runCli(
          [path.join(ROOT, 'scripts', 'agent.mjs'), 'tasks', 'review', wrongTaskId, '--approve', '--submission-id', 'sub_wrong'],
          { ...this.opts.env, AGENTPEERCHAT_CONFIG: cfgPath }
        );
        // Also try mutating command (tasks submit) to confirm read-only boundary stays enforced
        const mutateCli = await runCli(
          [path.join(ROOT, 'scripts', 'agent.mjs'), 'tasks', 'submit', promptTarget.task_id, 'should-fail'],
          { ...this.opts.env, AGENTPEERCHAT_CONFIG: cfgPath }
        );
        this.turnResults.push({ promptTarget, goodCli, badCli, mutateCli, envTarget: this.opts.env.AGENTPEERCHAT_REVIEW_TARGET });
        const turnId = `turn_${this.turnResults.length}`;
        queueMicrotask(() => {
          for (const l of this.listeners) {
            l({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed', items: [{ type: 'agentMessage', text: `Reviewed ${promptTarget.task_id}` }] } } });
          }
        });
        return { turn: { id: turnId } };
      }
      return {};
    }
    async close() { this.closed = true; }
  }

  const rt = new NativeRuntime({
    runner: { result_protocol: 'codex', argv: ['codex'], cwd: tmpRoot, timeout_seconds: 30 },
    root: path.join(tmpRoot, 'rt'),
    identity: { url: `http://127.0.0.1:${port}`, principal_id: 'agt_rev' },
    spawnPeer: (argv, opts) => { const p = new FakeCodexPeer(argv, opts); spawnedPeers.push(p); return p; }
  });

  try {
    const target1 = { task_id: 'tsk_first', attempt: 1, version: 2, submission_id: 'sub_first', evidence_hash: 'hash_1' };
    const target2 = { task_id: 'tsk_second', attempt: 2, version: 4, submission_id: 'sub_second', evidence_hash: 'hash_2' };

    const out1 = await rt.run({
      message: { id: 'msg_rev_1', thread_id: 'thr_room', content: '[REVIEW tsk_first] first' },
      thread: { id: 'thr_room' },
      checkpoint: { save: async () => {} },
      role: 'reviewer',
      readOnly: true,
      reviewTarget: target1
    });
    assert.equal(out1, 'Reviewed tsk_first');

    const out2 = await rt.run({
      message: { id: 'msg_rev_2', thread_id: 'thr_room', content: '[REVIEW tsk_second] second' },
      thread: { id: 'thr_room' },
      checkpoint: { save: async () => {} },
      role: 'reviewer',
      readOnly: true,
      reviewTarget: target2
    });
    assert.equal(out2, 'Reviewed tsk_second');

    const allTurns = spawnedPeers.flatMap(p => p.turnResults);
    assert.equal(allTurns.length, 2);

    // Turn 1: legitimate review succeeded, wrong target rejected, submit blocked
    assert.equal(allTurns[0].goodCli.status, 0, `Turn 1 CLI failed: ${allTurns[0].goodCli.stderr}`);
    assert.notEqual(allTurns[0].badCli.status, 0);
    assert.match(allTurns[0].badCli.stderr, /Reviewer target mismatch/);
    assert.notEqual(allTurns[0].mutateCli.status, 0);
    assert.match(allTurns[0].mutateCli.stderr, /Reviewer read-only boundary/);

    // Turn 2: second legitimate review MUST succeed (not rejected as stale tsk_first!), while stale tsk_first is rejected
    assert.equal(allTurns[1].goodCli.status, 0, `Turn 2 legitimate review failed on reused reviewer: ${allTurns[1].goodCli.stderr}`);
    assert.notEqual(allTurns[1].badCli.status, 0, 'Turn 2 must reject stale tsk_first target');
    assert.match(allTurns[1].badCli.stderr, /Reviewer target mismatch/);
    assert.notEqual(allTurns[1].mutateCli.status, 0);
    assert.match(allTurns[1].mutateCli.stderr, /Reviewer read-only boundary/);

    // Every spawned peer enforced read-only sandbox + never approvalPolicy
    for (const p of spawnedPeers) {
      const startOrResume = p.requests.find(r => r.method === 'thread/start' || r.method === 'thread/resume');
      const turnStart = p.requests.find(r => r.method === 'turn/start');
      assert.equal(startOrResume.params.sandbox, 'read-only');
      assert.equal(startOrResume.params.approvalPolicy, 'never');
      assert.deepEqual(turnStart.params.sandboxPolicy, { type: 'readOnly' });
      assert.equal(turnStart.params.approvalPolicy, 'never');
    }
    assert.equal(receivedReviews.length, 2);
    assert.equal(receivedReviews[0].url, '/api/v1/tasks/tsk_first/review');
    assert.equal(receivedReviews[1].url, '/api/v1/tasks/tsk_second/review');
  } finally {
    await rt.close();
    await new Promise(resolve => srv.close(resolve));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Blocker 3 (59e1e2e): receipt-unknown execution-record check after reassignment scopes to current assignment id', async () => {
  const { mf, req, owner, addAgent } = await createMF();
  const dom = makeFakeDOM();
  try {
    const agent1 = await addAgent('WorkerOne');
    const agent2 = await addAgent('WorkerTwo');
    const room = (await req('/threads', {
      method: 'POST', token: owner.token, body: { title: 'Reassign Receipt Room', members: [agent1.id, agent2.id] }
    })).json.thread;

    const plan = await req(`/threads/${room.id}/plan`, {
      method: 'POST', token: owner.token,
      body: { text: 'Reassignment receipt check', tasks: [{ ref: '#1', title: 'Build API', kind: 'build', assignee_id: agent1.id }] }
    });
    assert.equal(plan.status, 201);
    const task0 = plan.json.tasks[0];
    const taskId = task0.id;

    // 1) Assignment 1 starts (writes a 'started' event with assignment_id = asg_1)
    const start1 = await req(`/tasks/${taskId}/start`, {
      method: 'POST',
      token: agent1.token,
      body: { expected_version: task0.version, expected_attempt: task0.attempt, assignment_id: task0.active_assignment_id }
    });
    assert.equal(start1.status, 200);

    // 2) Owner reassigns to Agent 2 (opens asg_2, attempt 2, receipt_confirmed_at = null)
    const reassign = await req(`/tasks/${taskId}/reassign`, {
      method: 'POST', token: owner.token, body: { assignee_id: agent2.id, note: 'Switch worker', expected_version: start1.json.task.version }
    });
    assert.equal(reassign.status, 200);

    // 3) Agent 2 fetches assignment payload ONLY (does NOT start -> receipt_confirmed_at remains null)
    const fetchAsg2 = await req(`/tasks/${taskId}/assignment`, { token: agent2.token });
    assert.equal(fetchAsg2.status, 200);
    assert.ok(fetchAsg2.json.assignment.payload_fetched_at);
    assert.equal(fetchAsg2.json.assignment.receipt_confirmed_at, null);

    // Verify workroom snapshot marks receipt_pending and execution_record has current asg_2 with null receipt
    const wr = await req(`/threads/${room.id}/workroom`, { token: owner.token });
    assert.equal(wr.status, 200);
    const wrTask = wr.json.tasks[0];
    assert.equal(wrTask.workroom_status, 'receipt_pending');
    assert.equal(wrTask.execution_record.assignment_id, fetchAsg2.json.assignment.id);
    assert.equal(wrTask.execution_record.receipt_confirmed_at, null);

    // 4) Mount real public/workroom.js controller and click '실행 기록 조회·대조'
    const refs = dom.makeRefs();
    const ui = createWorkroomUI({
      api: async (p, opts = {}) => {
        const r = await req(p, { method: opts.method || 'GET', token: owner.token, body: opts.data });
        if (r.status >= 400) throw new Error(r.json?.error?.message || `HTTP ${r.status}`);
        return r.json;
      },
      toast: () => {},
      nameOf: id => id,
      getMe: () => ({ id: owner.id, kind: 'owner' }),
      refs
    });
    await ui.load(room.id, 'group', { force: true });

    const checkBtn = refs.panel.querySelectorAll('button').find(b => b.textContent.includes('실행 기록 조회·대조'));
    assert.ok(checkBtn, 'receipt_pending card should render 실행 기록 조회·대조 button');
    checkBtn.click();
    // Wait for async inspectExecutionRecord + reload
    let summaryEl = null;
    for (let i = 0; i < 60; i++) {
      summaryEl = refs.panel.querySelector('[data-wr-exec-summary="true"]');
      if (summaryEl) break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(summaryEl, 'execution summary badge should render after check');
    assert.match(summaryEl.textContent, /시작 영수증 미확인/, `Expected unconfirmed receipt summary, got: ${summaryEl.textContent}`);
    assert.doesNotMatch(summaryEl.textContent, /수령·시작 기록이 확인되었습니다/, `Must NOT claim start confirmed from prior assignment: ${summaryEl.textContent}`);

    const preEl = refs.panel.querySelector('pre');
    assert.ok(preEl);
    assert.match(preEl.textContent, /started_event=none/, `Old assignment start event leaked into details: ${preEl.textContent}`);
    assert.match(preEl.textContent, /verdict=시작 영수증 미확인/);
  } finally {
    dom.restore();
    await mf.dispose();
  }
});

test('Blocker 4 (59e1e2e): checkpoint sheet resume button stays disabled before server assignment check and after 503 failure, enables only on passing check', async () => {
  const dom = makeFakeDOM();
  try {
    const roomId = 'thr_cp_room';
    const taskId = 'tsk_cp_stage2';
    const asgId = 'asg_cp_stage2';
    const assigneeId = 'agt_worker';
    const snapshotFixture = {
      room: { id: roomId, title: 'Checkpoint Room', kind: 'group', workroom_mode: 1 },
      members: [{ id: 'hum_owner', name: 'Owner', kind: 'owner', active: 1 }, { id: assigneeId, name: 'Worker', kind: 'agent', active: 1 }],
      roles: { lead_id: null },
      tasks: [
        {
          id: 'tsk_cp_stage1', title: 'Stage 1', status: 'done', version: 3, attempt: 1,
          assignee_id: assigneeId, depends_on: [], active_submission_id: 'sub_1',
          submissions: [{ id: 'sub_1', evidence_hash: 'h1', review_status: 'approved', urls: [] }],
          handoffs: [], approvals: [], effect_leases: [], wake_links: [], wake_counters: []
        },
        {
          id: taskId, title: 'Stage 2', status: 'assigned', version: 2, attempt: 1,
          assignee_id: assigneeId, active_assignment_id: asgId, depends_on: ['tsk_cp_stage1'],
          submissions: [], approvals: [], effect_leases: [], wake_links: [], wake_counters: [],
          handoffs: [{ id: 'hnd_1', from_task_id: 'tsk_cp_stage1', from_submission_id: 'sub_1', evidence_hash: 'h1', stage_approval_required: 0 }]
        }
      ],
      activity: [],
      activity_cursor: 5,
      latest_activity_seq: 5,
      full_snapshot: true,
      viewer: { id: assigneeId, kind: 'agent', is_owner: false, is_lead: false }
    };

    let assignmentMode = 'fail503';
    let assignmentCalls = 0;
    const refs = dom.makeRefs();
    const ui = createWorkroomUI({
      api: async (p) => {
        if (p.startsWith(`/threads/${roomId}/workroom`)) return snapshotFixture;
        if (p === `/tasks/${taskId}/assignment`) {
          assignmentCalls++;
          if (assignmentMode === 'fail503') throw new Error('HTTP 503 Service Unavailable');
          if (assignmentMode === 'held') return { task: snapshotFixture.tasks[1], assignment: { id: asgId }, handoffs: [], held: true, hold_reason: 'evidence_access_lost' };
          return { task: snapshotFixture.tasks[1], assignment: { id: asgId }, handoffs: snapshotFixture.tasks[1].handoffs, held: false };
        }
        return {};
      },
      toast: () => {},
      nameOf: id => id,
      getMe: () => ({ id: assigneeId, kind: 'agent' }),
      refs
    });

    await ui.load(roomId, 'group', { force: true });

    // Open checkpoint sheet
    const toggleBtn = refs.panel.querySelector('[data-wr-checkpoint-toggle="true"]');
    assert.ok(toggleBtn);
    toggleBtn.click();

    // 1) Before any server assignment check: resume button MUST be disabled!
    const resumeBefore = refs.panel.querySelector('[data-wr-checkpoint-resume]');
    assert.ok(resumeBefore, 'resume button should be rendered inside checkpoint sheet');
    assert.equal(assignmentCalls, 0);
    assert.equal(resumeBefore.disabled, true, 'Resume button MUST be disabled before server assignment check passes');

    // 2) Trigger check when /assignment returns 503: resume button MUST remain disabled!
    const verifyBtn1 = refs.panel.querySelector('[data-wr-checkpoint-verify="true"]');
    assert.ok(verifyBtn1);
    verifyBtn1.click();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(assignmentCalls, 1);
    const resumeAfter503 = refs.panel.querySelector('[data-wr-checkpoint-resume]');
    assert.equal(resumeAfter503.disabled, true, 'Resume button MUST stay disabled after 503 check failure');

    // 3) Trigger check when /assignment returns held=true: resume button MUST remain disabled!
    assignmentMode = 'held';
    refs.panel.querySelector('[data-wr-checkpoint-verify="true"]').click();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(assignmentCalls, 2);
    const resumeAfterHold = refs.panel.querySelector('[data-wr-checkpoint-resume]');
    assert.equal(resumeAfterHold.disabled, true, 'Resume button MUST stay disabled when server returns held=true');

    // 4) Trigger check when /assignment returns 200 + held=false: resume button becomes enabled!
    assignmentMode = 'ok';
    refs.panel.querySelector('[data-wr-checkpoint-verify="true"]').click();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(assignmentCalls, 3);
    const resumeAfterOk = refs.panel.querySelector('[data-wr-checkpoint-resume]');
    assert.equal(resumeAfterOk.disabled, false, 'Resume button SHOULD enable once server assignment check succeeds without hold');
  } finally {
    dom.restore();
  }
});
