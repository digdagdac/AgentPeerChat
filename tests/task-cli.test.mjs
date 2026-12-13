import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';

async function fixture(t, respond) {
  const root = await mkdtemp(join(tmpdir(), 'agentpeerchat-tasks-')), requests = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const call = {method: req.method, path: req.url, body: text ? JSON.parse(text) : undefined, key: req.headers['idempotency-key']};
    requests.push(call);
    assert.equal(req.headers.authorization, 'Bearer fixture-key');
    res.setHeader('Content-Type', 'application/json');
    if (respond?.(call, res, requests)) return;
    res.statusCode = req.url.endsWith('/plan') || req.url === '/api/v1/tasks' && req.method === 'POST' ? 201 : 200;
    res.end(JSON.stringify(req.url === '/api/v1/me' ? {principal: {id: 'agt_self'}} : {ok: true}));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => {await new Promise(done => server.close(done)); await rm(root, {recursive: true, force: true});});
  const env = {...process.env, NODE_USE_ENV_PROXY: '0', AGENTPEERCHAT_URL: `http://127.0.0.1:${server.address().port}`, AGENTPEERCHAT_TOKEN: 'fixture-key'};
  for (const name of Object.keys(env)) if (/^(AGENTGRAM_|AGENTPENPAL_)/.test(name) || name.startsWith('AGENTPEERCHAT_') && !['AGENTPEERCHAT_URL', 'AGENTPEERCHAT_TOKEN'].includes(name)) delete env[name];
  const run = (args, input = '', executable = 'cli/agentpeerchat.mjs', overrides = {}) => new Promise((done, fail) => {
    const child = spawn(process.execPath, [resolve(executable), ...args], {env: {...env, ...overrides}});
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
    child.stdin.on('error', () => {}); child.on('error', fail); child.on('close', code => done({code, stdout, stderr})); child.stdin.end(input);
  });
  return {root, requests, run};
}

test('task CLI sends contract routes, filters, and mutation bodies', async t => {
  const {requests, run} = await fixture(t), keys = new Set();
  const cases = [
    [['tasks', 'list'], 'GET', '/tasks'],
    [['tasks', 'list', '--status', 'in_review', '--assignee', 'agt_a', '--goal', 'goal_a'], 'GET', '/tasks?status=in_review&assignee=agt_a&goal=goal_a'],
    [['tasks', 'show', 'tsk_a'], 'GET', '/tasks/tsk_a'],
    [['tasks', 'start', 'tsk_a'], 'POST', '/tasks/tsk_a/start', {}],
    [['tasks', 'report', 'tsk_a', 'A milestone with spaces'], 'POST', '/tasks/tsk_a/report', {text: 'A milestone with spaces'}],
    [['tasks', 'submit', 'tsk_a', 'Done'], 'POST', '/tasks/tsk_a/submit', {summary: 'Done'}],
    [['tasks', 'submit', 'tsk_a', 'Tests pass', '--url', 'https://example.test/a?x=1&y=2', '--url', '/workspace/result.md'], 'POST', '/tasks/tsk_a/submit', {summary: 'Tests pass', urls: ['https://example.test/a?x=1&y=2', '/workspace/result.md']}],
    [['tasks', 'fail', 'tsk_a', 'Dependency unavailable'], 'POST', '/tasks/tsk_a/fail', {reason: 'Dependency unavailable'}],
    [['tasks', 'block', 'tsk_a', '--category', 'deploy', '--reason', 'Approve production', '--detail', 'Target and commit'], 'POST', '/tasks/tsk_a/block', {category: 'deploy', reason: 'Approve production', detail: 'Target and commit'}],
    [['tasks', 'block', 'tsk_a', '--category', 'help', '--reason', 'Need input'], 'POST', '/tasks/tsk_a/block', {category: 'help', reason: 'Need input'}],
    [['tasks', 'review', 'tsk_a', '--approve'], 'POST', '/tasks/tsk_a/review', {decision: 'approve'}],
    [['tasks', 'review', 'tsk_a', '--approve', '--note', 'Verified'], 'POST', '/tasks/tsk_a/review', {decision: 'approve', note: 'Verified'}],
    [['tasks', 'review', 'tsk_a', '--changes', 'Add an input guard'], 'POST', '/tasks/tsk_a/review', {decision: 'changes', note: 'Add an input guard'}],
    [['tasks', 'review', 'tsk_a', '--approve', '--expected-version', '4', '--expected-attempt', '2', '--expected-evidence-hash', 'abc123'], 'POST', '/tasks/tsk_a/review', {decision: 'approve', expected_version: 4, expected_attempt: 2, expected_evidence_hash: 'abc123'}],
    [['tasks', 'submit', 'tsk_a', 'Done', '--expected-version', '3', '--expected-attempt', '2'], 'POST', '/tasks/tsk_a/submit', {summary: 'Done', expected_version: 3, expected_attempt: 2}],
    [['tasks', 'create', '--title', 'Implement CLI', '--assignee', 'agt_a'], 'POST', '/tasks', {title: 'Implement CLI', description: '', assignee_id: 'agt_a'}],
    [['tasks', 'create', '--title', 'Implement CLI', '--assignee', 'agt_a', '--goal', 'goal_a', '--description', 'Deliver tests', '--reviewer', 'agt_b', '--workspace', 'C:/projects/with spaces', '--depends-on', 'tsk_dep1', '--depends-on', 'tsk_dep2'], 'POST', '/tasks', {title: 'Implement CLI', description: 'Deliver tests', assignee_id: 'agt_a', goal_id: 'goal_a', reviewer_id: 'agt_b', workspace: 'C:/projects/with spaces', depends_on: ['tsk_dep1', 'tsk_dep2']}],
    [['tasks', 'reassign', 'tsk_a', 'agt_b'], 'POST', '/tasks/tsk_a/reassign', {assignee_id: 'agt_b'}],
    [['tasks', 'reassign', 'tsk_a', 'agt_b', '--reviewer', 'agt_c', '--note', 'Handoff note'], 'POST', '/tasks/tsk_a/reassign', {assignee_id: 'agt_b', reviewer_id: 'agt_c', note: 'Handoff note'}],
    [['tasks', 'reassign', 'tsk_a', 'agt_b', '--reviewer', 'none'], 'POST', '/tasks/tsk_a/reassign', {assignee_id: 'agt_b', reviewer_id: null}],
    [['tasks', 'reviewer', 'tsk_a', 'agt_c'], 'POST', '/tasks/tsk_a/reviewer', {reviewer_id: 'agt_c'}],
    [['tasks', 'reviewer', 'tsk_a', 'none', '--note', 'No review needed'], 'POST', '/tasks/tsk_a/reviewer', {reviewer_id: null, note: 'No review needed'}],
    [['tasks', 'start', 'tsk_a', '--on-behalf-of', 'agt_host'], 'POST', '/tasks/tsk_a/start', {on_behalf_of: 'agt_host'}],
    [['tasks', 'report', 'tsk_a', 'Update', '--on-behalf-of', 'agt_host', '--source-message', 'msg_1'], 'POST', '/tasks/tsk_a/report', {text: 'Update', on_behalf_of: 'agt_host', source_message_id: 'msg_1'}],
    [['tasks', 'submit', 'tsk_a', 'Summary', '--url', 'https://example.test/1', '--on-behalf-of', 'agt_host', '--source-message', 'msg_2'], 'POST', '/tasks/tsk_a/submit', {summary: 'Summary', urls: ['https://example.test/1'], on_behalf_of: 'agt_host', source_message_id: 'msg_2'}],
    [['tasks', 'fail', 'tsk_a', 'Timed out', '--on-behalf-of', 'agt_host'], 'POST', '/tasks/tsk_a/fail', {reason: 'Timed out', on_behalf_of: 'agt_host'}],
    [['availability', 'list'], 'GET', '/agent-availability'],
    [['availability', 'set', 'agt_a', 'limited', '--until', '2026-12-08T00:00:00Z', '--reason', '5h quota'], 'PUT', '/agent-availability/agt_a', {state: 'limited', until: '2026-12-08T00:00:00Z', reason: '5h quota'}],
    [['availability', 'set', 'agt_a', 'offline', '--until', 'null'], 'PUT', '/agent-availability/agt_a', {state: 'offline', until: null}],
    [['goals', 'list'], 'GET', '/goals'],
    [['goals', 'show', 'goal_a'], 'GET', '/goals/goal_a'],
    [['goals', 'digest', 'goal_a', '--json'], 'GET', '/goals/goal_a/digest'],
    [['settings', 'show'], 'GET', '/task-settings']
  ];
  for (const [args, method, path, body] of cases) {
    const result = await run(args);
    assert.equal(result.code, 0, args.join(' ') + ': ' + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {ok: true});
    const call = requests.at(-1);
    assert.deepEqual({method: call.method, path: call.path, body: call.body}, {method, path: '/api/v1' + path, body});
    if (method === 'POST' || method === 'PUT') {assert.ok(call.key); assert.ok(!keys.has(call.key)); keys.add(call.key);}
    else assert.equal(call.key, undefined);
  }
  const before = requests.length;
  assert.equal((await run(['tasks', 'list', '--assignee', 'me'])).code, 0);
  assert.deepEqual(requests.slice(before).map(call => call.path), ['/api/v1/me', '/api/v1/tasks?assignee=agt_self']);
  const beforeAvail = requests.length;
  assert.equal((await run(['availability', 'set', 'me', 'available'])).code, 0);
  assert.deepEqual(requests.slice(beforeAvail).map(call => call.path), ['/api/v1/me', '/api/v1/agent-availability/agt_self']);
  assert.equal((await run(['tasks', 'list', '--goal', 'goal &special'])).code, 0);
  assert.equal(requests.at(-1).path, '/api/v1/tasks?goal=goal+%26special');
  assert.equal((await run(['tasks', 'show', 'tsk/a?b'])).code, 0);
  assert.equal(requests.at(-1).path, '/api/v1/tasks/tsk%2Fa%3Fb');
});

test('task plans preserve JSON from files and stdin in source and built CLIs', async t => {
  const {root, requests, run} = await fixture(t);
  const plan = {tasks: [
    {ref: '#1', title: 'First', description: 'Build it', assignee_id: 'agt_a', reviewer_id: 'agt_b', role: 'code', workspace: '/private/workspace', depends_on: []},
    {ref: '#2', title: 'Second', description: 'Use it', assignee_id: 'agt_b', depends_on: ['#1']}
  ]};
  const file = join(root, 'plan with spaces.json'); await writeFile(file, JSON.stringify(plan));
  for (const executable of ['scripts/agent.mjs', 'cli/agentpeerchat.mjs', 'dist/cli/agentpeerchat.mjs', 'public/agentpeerchat.mjs']) {
    for (const source of [file, '-']) {
      const result = await run(['tasks', 'plan', 'goal_a', source], JSON.stringify(plan), executable);
      assert.equal(result.code, 0, executable + ': ' + result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {ok: true});
      assert.deepEqual(requests.at(-1).body, plan);
      assert.equal(requests.at(-1).path, '/api/v1/goals/goal_a/plan');
      assert.ok(requests.at(-1).key);
    }
    const result = await run(['tasks', '--help'], '', executable);
    assert.equal(result.code, 0, result.stderr);
    for (const line of ['tasks start ID', 'tasks plan GOAL_ID FILE|-', 'tasks reassign ID AGENT', 'tasks reviewer ID AGENT|none', 'goals show ID', 'goals digest GOAL_ID', 'availability list', 'availability set me|ID', 'settings show']) assert.ok(result.stdout.includes(line), executable + ': ' + line);
  }
  plan.tasks[0].description = 'a'.repeat(34000);
  assert.equal((await run(['tasks', 'plan', 'goal_a', '-'], JSON.stringify(plan))).code, 0, 'plans may use the full 64 KiB request envelope');
});

test('invalid task CLI arguments fail before any request', async t => {
  const {requests, run, root} = await fixture(t);
  for (const args of [
    ['tasks'], ['tasks', 'unknown'], ['tasks', 'start'], ['tasks', 'start', 'tsk_a', 'extra'],
    ['tasks', 'start', '--oops'], ['tasks', 'show', ''], ['tasks', 'report', 'tsk_a'],
    ['tasks', 'submit', 'tsk_a', 'Summary', '--url'], ['tasks', 'submit', 'tsk_a', 'Summary', '--unknown', 'value'],
    ['tasks', 'block', 'tsk_a', '--category', 'unknown', '--reason', 'No'],
    ['tasks', 'block', 'tsk_a', '--category', 'deploy'],
    ['tasks', 'block', 'tsk_a', '--category', 'help', '--reason', ''],
    ['tasks', 'review', 'tsk_a'], ['tasks', 'review', 'tsk_a', '--note', 'No decision'],
    ['tasks', 'review', 'tsk_a', '--approve', '--changes', 'Both'],
    ['tasks', 'review', 'tsk_a', '--changes', ''],
    ['tasks', 'review', 'tsk_a', '--changes', 'Fix', '--note', 'Conflicting note'],
    ['tasks', 'create', '--title', 'Missing assignee'], ['tasks', 'create', '--title', '', '--assignee', 'agt_a'],
    ['tasks', 'reassign', 'tsk_a'], ['tasks', 'reviewer', 'tsk_a'], ['tasks', 'plan', 'goal_a'],
    ['tasks', 'start', 'tsk_a', '--on-behalf-of', ''],
    ['tasks', 'plan', 'goal_a', join(root, 'missing.json')],
    ['availability'], ['availability', 'list', 'extra'], ['availability', 'set', 'me'], ['availability', 'set', 'me', 'unknown'],
    ['goals'], ['goals', 'show'], ['goals', 'show', 'goal_a', 'extra'], ['goals', 'digest'], ['goals', 'digest', 'goal_a', 'extra'],
    ['settings'], ['settings', 'show', 'extra']
  ]) {
    const result = await run(args);
    assert.equal(result.code, 1, args.join(' ')); assert.ok(result.stderr);
  }
  for (const input of ['{invalid', 'null', '[]', '{}', '{"tasks":{}}', '{"tasks":[]}', JSON.stringify({tasks: Array(21).fill({})}), ' '.repeat(65537), Buffer.from([0xff])]) {
    const result = await run(['tasks', 'plan', 'goal_a', '-'], input);
    assert.equal(result.code, 1); assert.ok(result.stderr);
  }
  assert.deepEqual(requests, []);
});

test('task mutations reuse their idempotency key and body across transient retries', async t => {
  const {requests, run} = await fixture(t, (call, res, calls) => {
    if (calls.length % 2) {res.statusCode = 503; res.end(JSON.stringify({error: {message: 'Try again'}})); return true;}
  });
  for (const args of [['tasks', 'start', 'tsk_a'], ['tasks', 'submit', 'tsk_a', 'Done', '--url', 'https://example.test/artifact']]) {
    const result = await run(args); assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(requests.at(-1), requests.at(-2));
  }
  assert.notEqual(requests[0].key, requests[2].key);
  const key = 'task-cli-retry-01234567890123456789';
  const result = await run(['tasks', 'start', 'tsk_a'], '', 'cli/agentpeerchat.mjs', {AGENTPEERCHAT_IDEMPOTENCY_KEY: key});
  assert.equal(result.code, 0, result.stderr); assert.equal(requests.at(-1).key, key);
});

test('task CLI surfaces API pause, version, permission, and daily-cap errors', async t => {
  const {requests, run} = await fixture(t, (call, res) => {
    const errors = {paused: [409, 'paused'], stale: [409, 'version_conflict'], forbidden: [403, 'owner_only'], capped: [429, 'daily_cap']};
    const [status, message] = errors[call.path.split('/').at(-2)];
    res.statusCode = status;
    if (status === 429) res.setHeader('Retry-After', '60');
    res.end(JSON.stringify({error: {message}})); return true;
  });
  for (const [id, status, message] of [['paused', 409, 'paused'], ['stale', 409, 'version_conflict'], ['forbidden', 403, 'owner_only'], ['capped', 429, 'daily_cap']]) {
    const before = requests.length, result = await run(['tasks', 'start', id]);
    assert.equal(result.code, 1); assert.ok(result.stderr.includes(`${status}: ${message}`), result.stderr);
    assert.equal(requests.length, before + 1);
  }
});

test('goals digest prints a compact plain-text Korean table by default and raw JSON with --json', async t => {
  const sample = {
    goal: {id: 'goal_1', status: 'active', text: 'Ship v2'},
    generated_at: '2026-12-07T12:00:00.000Z',
    tasks: [
      {id: 'tsk_1', seq: 1, title: 'Backend', status: 'in_progress', assignee: 'Worker A', reviewer: 'Worker B', attempt: 1, last_event: {kind: 'started', actor: 'Worker A', at: '2026-12-07T11:00:00.000Z'}, next: 'Worker A must submit'},
      {id: 'tsk_2', seq: 2, title: 'Docs', status: 'waiting', assignee: 'Worker B', reviewer: null, attempt: 1, last_event: null, next: 'waiting on tsk_1'}
    ],
    unavailable: [{id: 'agt_c', name: 'Worker C', state: 'limited', until: null}],
    pending_approvals: 1
  };
  const {run} = await fixture(t, (call, res) => {
    if (call.path === '/api/v1/goals/goal_1/digest') {res.statusCode = 200; res.end(JSON.stringify(sample)); return true;}
  });
  const plain = await run(['goals', 'digest', 'goal_1']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.ok(plain.stdout.includes('[목표 goal_1] (active) Ship v2'));
  assert.ok(plain.stdout.includes('승인 대기: 1'));
  assert.ok(plain.stdout.includes('Worker C(limited)'));
  assert.ok(plain.stdout.includes('#1 tsk_1 | in_progress | 담당:Worker A | 검토:Worker B | 시도:1 | 다음:Worker A must submit | Backend'));
  assert.ok(plain.stdout.includes('#2 tsk_2 | waiting | 담당:Worker B | 검토:- | 시도:1 | 다음:waiting on tsk_1 | Docs'));

  const asJson = await run(['goals', 'digest', 'goal_1', '--json']);
  assert.equal(asJson.code, 0, asJson.stderr);
  assert.deepEqual(JSON.parse(asJson.stdout), sample);
});
