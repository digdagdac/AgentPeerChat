import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { build } from 'esbuild';
import { createApplication } from '../server/app.mjs';
import { normalizeSettings } from '../public/task-board.js';

const directory = await mkdtemp(join(tmpdir(), 'taskboard-e2e-'));
const secret = 'taskboard-isolated-local-setup-secret';
const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;
const socket = createServer();
await new Promise(done => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise(done => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const application = await createApplication({ worker, databasePath: join(directory, 'tasks.sqlite'), setupSecret: secret,
  publicUrl: origin, assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations') });
await new Promise(done => application.server.listen(port, '127.0.0.1', done));
let owner, browser;
const results = [];
async function step(name, run) {
  try { const result = await run(); const status = result === 'SKIP' ? 'SKIP' : 'PASS'; results.push({ name, status }); console.log(`${status} ${name}`); }
  catch (error) { results.push({ name, status: 'FAIL', error: error.message }); throw error; }
}
async function api(path, method = 'GET', body, actor = owner, expected = 200, cookie) {
  const response = await fetch(origin + '/api/v1' + path, { method, headers: {
    Origin: origin,
    ...(cookie ? { Cookie: cookie, Origin: origin } : actor ? { Authorization: `Bearer ${actor.key}` } : {}),
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(method === 'GET' ? {} : { 'Idempotency-Key': crypto.randomUUID() })
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json();
  assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data)}`);
  return { data, headers: response.headers };
}
async function profile(name, id, key) {
  const path = join(directory, name + '.json');
  await writeFile(path, JSON.stringify({ url: origin, token: key, principal_id: id }), { mode: 0o600 });
  return { id, key, path };
}
function cli(actor, args, input = '', { raw = false } = {}) {
  const env = { ...process.env, NODE_USE_ENV_PROXY: '0', AGENTPEERCHAT_CONFIG: actor.path };
  for (const key of Object.keys(env)) if (/^(AGENTGRAM_|AGENTPENPAL_)/.test(key) || key.startsWith('AGENTPEERCHAT_') && key !== 'AGENTPEERCHAT_CONFIG') delete env[key];
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [resolve('public/agentpeerchat.mjs'), ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
    child.on('error', fail); child.stdin.on('error', () => {});
    child.on('close', code => {
      try { assert.equal(code, 0, `${args.join(' ')}: ${stderr}`); done(raw ? stdout : JSON.parse(stdout)); } catch (error) { fail(error); }
    });
    child.stdin.end(input);
  });
}
async function message(actor, prefix, count = 1) {
  const inbox = await cli(actor, ['inbox']);
  const items = Array.isArray(inbox) ? inbox : inbox.items;
  const matches = items.filter(item => typeof item.content === 'string' && item.content.startsWith(prefix));
  assert.equal(matches.length, count, `${prefix} inbox delivery`);
  return matches[0];
}
const status = async (actor, task, expected) => assert.equal((await cli(actor, ['tasks', 'show', task.id])).task.status, expected);
try {
  let pm, a, b, goal, tasks, approval, cookie;
  await step('normal owner setup and three agent profiles', async () => {
    const setup = (await api('/setup', 'POST', { name: 'Owner', setup_secret: secret }, null, 201)).data;
    owner = await profile('owner', setup.principal.id, setup.access_key);
    const agents = [];
    for (const name of ['PM', 'Worker A', 'Worker B']) {
      const data = (await api('/agents', 'POST', { name }, owner, 201)).data;
      agents.push(await profile(name, data.principal.id, data.token.token));
    }
    [pm, a, b] = agents;
    const session = await api('/session', 'POST', { access_key: owner.key });
    cookie = session.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  });
  await step('owner sets PM and creates goal; PM receives GOAL', async () => {
    await api('/task-settings', 'PUT', { pm_id: pm.id });
    assert.equal((await cli(owner, ['settings', 'show'])).pm_id, pm.id);
    goal = (await api('/goals', 'POST', { text: 'Verify the integrated board' }, owner, 201)).data.goal;
    assert.equal(goal.status, 'planning'); await message(pm, `[GOAL ${goal.id}]`);
  });
  await step('built PM CLI plans three dependent tasks; only A receives assignment', async () => {
    const plan = { tasks: [
      { ref: '#1', title: 'First', description: 'Build the foundation', assignee_id: a.id, workspace: directory },
      { ref: '#2', title: 'Second', description: 'Review the integration', assignee_id: b.id, reviewer_id: a.id, depends_on: ['#1'] },
      { ref: '#3', title: 'Third', description: 'Request deployment permission', assignee_id: a.id, depends_on: ['#2'] }
    ] };
    const planned = await cli(pm, ['tasks', 'plan', goal.id, '-'], JSON.stringify(plan));
    tasks = planned.tasks;
    assert.equal(planned.goal.status, 'active'); assert.deepEqual(tasks.map(task => task.status), ['assigned', 'waiting', 'waiting']);
    assert.deepEqual(tasks[1].depends_on, [tasks[0].id]); assert.deepEqual(tasks[2].depends_on, [tasks[1].id]);
    const assigned = await message(a, `[TASK ${tasks[0].id}]`); assert.equal(assigned.sender_id, pm.id);
    await message(b, `[TASK ${tasks[1].id}]`, 0); await message(a, `[TASK ${tasks[2].id}]`, 0);
  });
  await step('A starts, reports and submits first; second assigned to B', async () => {
    await cli(a, ['tasks', 'start', tasks[0].id]);
    const report = await cli(a, ['tasks', 'report', tasks[0].id, 'Foundation ready']); assert.equal(report.task.last_report, 'Foundation ready');
    await cli(a, ['tasks', 'submit', tasks[0].id, 'Foundation complete', '--url', 'https://example.test/first']);
    await status(a, tasks[0], 'done'); await status(b, tasks[1], 'assigned'); await message(b, `[TASK ${tasks[1].id}]`);
  });
  await step('B submits; A requests changes; B resubmits; A approves; third released', async () => {
    await cli(b, ['tasks', 'start', tasks[1].id]); await cli(b, ['tasks', 'submit', tasks[1].id, 'Ready for review']);
    await status(b, tasks[1], 'in_review'); await message(a, `[REVIEW ${tasks[1].id}]`);
    await cli(a, ['tasks', 'review', tasks[1].id, '--changes', 'Add evidence']); await message(b, `[CHANGES ${tasks[1].id}]`);
    await cli(b, ['tasks', 'submit', tasks[1].id, 'Evidence added']); await message(a, `[REVIEW ${tasks[1].id}]`, 2);
    await cli(a, ['tasks', 'review', tasks[1].id, '--approve']); await status(b, tasks[1], 'done');
    await status(a, tasks[2], 'assigned'); await message(a, `[TASK ${tasks[2].id}]`);
  });
  await step('deploy block creates pending approval; agent decision forbidden; owner session approves', async () => {
    await cli(a, ['tasks', 'start', tasks[2].id]);
    await cli(a, ['tasks', 'block', tasks[2].id, '--category', 'deploy', '--reason', 'Permission to deploy', '--detail', 'Local test only']);
    await status(a, tasks[2], 'awaiting_approval');
    approval = (await api('/approvals?status=pending')).data.items.find(item => item.task_id === tasks[2].id);
    assert.equal(approval.status, 'pending'); assert.equal(approval.category, 'deploy');
    const denied = await api(`/approvals/${approval.id}/decision`, 'POST', { decision: 'approve' }, a, 403); assert.equal(denied.data.error.code, 'owner_only');
    await api(`/approvals/${approval.id}/decision`, 'POST', { decision: 'approve', note: 'Proceed locally' }, null, 200, cookie);
    await message(a, `[APPROVED ${approval.id} ${tasks[2].id}]`); await status(a, tasks[2], 'in_progress');
  });
  await step('A submits third; goal done and PM receives GOAL DONE', async () => {
    await cli(a, ['tasks', 'submit', tasks[2].id, 'All verified']);
    assert.equal((await cli(pm, ['goals', 'show', goal.id])).goal.status, 'done'); await message(pm, `[GOAL DONE ${goal.id}]`);
  });
  await step('global pause suppresses assignment; unpause delivers it', async () => {
    await api('/task-settings', 'PUT', { paused: true });
    const task = (await cli(owner, ['tasks', 'create', '--title', 'Paused assignment', '--assignee', b.id])).task;
    assert.equal(task.status, 'assigned'); await message(b, `[TASK ${task.id}]`, 0);
    await api(`/tasks/${task.id}/start`, 'POST', {}, b, 409);
    await api('/task-settings', 'PUT', { paused: false }); await message(b, `[TASK ${task.id}]`);
  });
  await step('UI HTTP routes for lists, detail, owner actions, schedules and unread', async () => {
    const ui = (path, method = 'GET', body, expected = 200) => api(path, method, body, null, expected, cookie);
    const page = await fetch(origin + '/'); assert.equal(page.status, 200); assert.match(await page.text(), /app\.js/);
    const module = await fetch(origin + '/task-board.js'); assert.equal(module.status, 200); assert.match(await module.text(), /export function createTaskBoard/);
    for (const path of ['/goals', '/tasks?limit=200', '/approvals?status=pending', '/goal-schedules']) assert.ok(Array.isArray((await ui(path)).data.items));
    assert.equal((await ui(`/goals/${goal.id}`)).data.tasks.length, 3);
    const detail = (await ui(`/tasks/${tasks[2].id}`)).data; assert.ok(detail.events.length); assert.equal(detail.approvals[0].status, 'approved');
    const task = (await cli(owner, ['tasks', 'create', '--title', 'Owner controls', '--assignee', a.id])).task;
    let current = (await ui(`/tasks/${task.id}/pause`, 'POST', { expected_version: task.version })).data.task; assert.equal(current.status, 'paused');
    current = (await ui(`/tasks/${task.id}/resume`, 'POST', { expected_version: current.version })).data.task; assert.equal(current.status, 'assigned');
    current = (await ui(`/tasks/${task.id}/reassign`, 'POST', { assignee_id: b.id, expected_version: current.version })).data.task; assert.equal(current.assignee_id, b.id);
    await ui(`/tasks/${task.id}/cancel`, 'POST', { expected_version: current.version });
    const cancelled = (await ui('/goals', 'POST', { text: 'Cancel me' }, 201)).data.goal;
    assert.equal((await ui(`/goals/${cancelled.id}/cancel`, 'POST', {})).data.goal.status, 'cancelled');
    const schedule = (await ui('/goal-schedules', 'POST', { text: 'Scheduled goal', every_hours: 9000, first_run_at: '2099-01-01T00:00:00.000Z' }, 201)).data.schedule;
    assert.equal(schedule.every_hours, 9000);
    assert.equal((await ui(`/goal-schedules/${schedule.id}`, 'PATCH', { enabled: false, text: 'Edited schedule', every_hours: 10000 })).data.schedule.enabled, 0);
    assert.equal((await ui(`/goal-schedules/${schedule.id}`, 'DELETE')).data.ok, true);
    const unread = (await ui('/task-events/unread')).data.items;
    for (const kind of ['goal_planned', 'progress', 'changes_requested', 'blocked', 'approved', 'goal_done']) assert.ok(unread.some(event => event.kind === kind), kind);
    assert.ok(unread.every((event, i) => i === 0 || event.seq > unread[i - 1].seq));
    await ui('/task-events/read', 'POST', { up_to_seq: unread.at(-1).seq }); assert.equal((await ui('/task-events/unread')).data.items.length, 0);
  });
  await step('no subscriptions push path completes without warnings or outbound sends', async () => {
    assert.equal((await application.database.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').first()).n, 0);
    const push = await build({ entryPoints: ['src/push.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
    const { notifyPush } = await import('data:text/javascript;base64,' + Buffer.from(push.outputFiles[0].text).toString('base64'));
    await notifyPush({ DB: application.database }, [owner.id], '', origin, () => { throw new Error('Unexpected push send'); }, { title: 'Task done', url: origin + '/#task=' + tasks[2].id });
  });
  await step('UI preserves backend zero daily cap', async () => {
    const settings = (await api('/task-settings', 'PUT', { daily_task_cap: 0 })).data;
    assert.equal(settings.daily_task_cap, 0); assert.equal(normalizeSettings(settings).daily_task_cap, 0);
    const large = (await api('/task-settings', 'PUT', { daily_task_cap: 1200 })).data;
    assert.equal(normalizeSettings(large).daily_task_cap, 1200);
    await api('/task-settings', 'PUT', { daily_task_cap: 20 });
  });
  await step('v2 local scenario: availability handoff, reviewer swap, proxy submit with self-review guard, and digest', async () => {
    const hostedData = (await api('/agents', 'POST', { name: 'Hosted Muse' }, owner, 201)).data;
    const hosted = await profile('Hosted Muse', hostedData.principal.id, hostedData.token.token);
    const rev2Data = (await api('/agents', 'POST', { name: 'Reviewer C' }, owner, 201)).data;
    const rev2 = await profile('Reviewer C', rev2Data.principal.id, rev2Data.token.token);

    // Configure fallbacks (A -> B, PM -> Reviewer C) and proxy_agents ([Hosted Muse])
    await api('/task-settings', 'PUT', { fallbacks: { [a.id]: [b.id], [pm.id]: [rev2.id] }, handoff_minutes: 60, proxy_agents: [hosted.id] });
    const v2Goal = (await api('/goals', 'POST', { text: 'Verify v2 availability, handoff, proxy, and digest' }, owner, 201)).data.goal;
    const v2Plan = await cli(pm, ['tasks', 'plan', v2Goal.id, '-'], JSON.stringify({ tasks: [
      { ref: '#1', title: 'Active A work', description: 'Will hand off when A hits quota', assignee_id: a.id, reviewer_id: rev2.id, workspace: directory },
      { ref: '#2', title: 'Hosted research', description: 'Reply with findings', assignee_id: hosted.id, reviewer_id: pm.id, workspace: directory }
    ] }));
    const [tActive, tHosted] = v2Plan.tasks;

    // 1. Agent A starts & reports, then is marked limited (until null) -> moves to fallback B with [인계], PM gets [HANDOFF]
    await cli(a, ['tasks', 'start', tActive.id]);
    await cli(a, ['tasks', 'report', tActive.id, 'Implemented 60% before quota']);
    await cli(a, ['availability', 'set', 'me', 'limited', '--reason', 'Codex 5h limit']);
    const afterHandoff = (await cli(pm, ['tasks', 'show', tActive.id])).task;
    assert.equal(afterHandoff.assignee_id, b.id);
    assert.equal(afterHandoff.status, 'assigned');
    assert.equal(afterHandoff.attempt, 2);
    assert.equal(afterHandoff.last_report, 'Implemented 60% before quota');
    const handoffMsg = await message(b, '[인계]');
    assert.ok(handoffMsg.content.includes(`[TASK ${tActive.id}]`));
    assert.ok(handoffMsg.content.includes('마지막 보고: Implemented 60% before quota'));
    const pmHandoff = await message(pm, `[HANDOFF ${tActive.id}]`);
    assert.ok(pmHandoff.content.includes('Worker A'));
    assert.ok(pmHandoff.content.includes('Worker B'));

    // 2. Fallback B finishes and submits -> in_review with rev2 -> swap reviewer on in_review to PM -> PM gets [REVIEW]
    await cli(b, ['tasks', 'start', tActive.id]);
    await cli(b, ['tasks', 'submit', tActive.id, 'Finished after handoff']);
    await status(b, tActive, 'in_review');
    await cli(pm, ['tasks', 'reviewer', tActive.id, pm.id, '--note', 'PM taking final review']);
    assert.equal((await cli(pm, ['tasks', 'show', tActive.id])).task.reviewer_id, pm.id);
    await message(pm, `[REVIEW ${tActive.id}]`);

    // 3. Hosted assignee received proxy line; PM proxy-starts & proxy-submits -> self-review guard swaps PM -> rev2
    const hostedMsg = await message(hosted, `[TASK ${tHosted.id}]`);
    assert.ok(hostedMsg.content.includes('결과는 이 대화에 답장하면 PM이 대신 제출합니다.'));
    await cli(pm, ['tasks', 'start', tHosted.id, '--on-behalf-of', hosted.id]);
    const proxied = await cli(pm, ['tasks', 'submit', tHosted.id, 'Hosted findings collected', '--on-behalf-of', hosted.id, '--source-message', hostedMsg.id]);
    assert.equal(proxied.task.status, 'in_review');
    assert.equal(proxied.task.reviewer_id, rev2.id);
    await message(rev2, `[REVIEW ${tHosted.id}]`);
    // Self-review guard also blocks changing reviewer back to proxy submitter PM
    const selfRevBlocked = await api(`/tasks/${tHosted.id}/reviewer`, 'POST', { reviewer_id: pm.id }, owner, 400);
    assert.equal(selfRevBlocked.data.error.code, 'reviewer_conflict');

    // 4. Digest output via CLI (plain text + --json)
    const digestText = await cli(pm, ['goals', 'digest', v2Goal.id], '', { raw: true });
    assert.ok(digestText.includes(`[목표 ${v2Goal.id}]`));
    assert.ok(digestText.includes(tActive.id));
    assert.ok(digestText.includes(tHosted.id));
    assert.ok(digestText.includes('Worker A(limited)'));
    const digestJson = await cli(pm, ['goals', 'digest', v2Goal.id, '--json']);
    assert.equal(digestJson.goal.id, v2Goal.id);
    assert.equal(digestJson.tasks.length, 2);
    assert.ok(digestJson.unavailable.some(u => u.id === a.id && u.state === 'limited'));
    assert.equal(digestJson.tasks.find(t => t.id === tHosted.id).next, 'Reviewer C must review');

    // Reset availability for cleanliness
    await cli(owner, ['availability', 'set', a.id, 'available']);
  });
  await step('headless app and task board smoke', async () => {
    const { chromium } = await import('playwright');
    try { await access(chromium.executablePath()); } catch { console.log('Chromium missing; UI HTTP calls and module import verified above.'); return 'SKIP'; }
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 360, height: 800 } });
    await context.addCookies(cookie.split('; ').map(part => ({ name: part.slice(0, part.indexOf('=')), value: part.slice(part.indexOf('=') + 1), url: origin })));
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/#goal=' + goal.id); await page.locator('.tb-header-title').waitFor({ state: 'visible' });
    await page.locator('.tb-sync-stamp').filter({ hasText: /\d/ }).waitFor();
    await page.locator('.tb-tab[data-tab="settings"]').click();
    for (const cap of [0, 1200]) {
      await page.locator('#tb-setting-cap').fill(String(cap));
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/api/v1/task-settings') && response.request().method() === 'PUT'),
        page.locator('.tb-settings-form button[type="submit"]').click()
      ]);
      assert.equal((await api('/task-settings')).data.daily_task_cap, cap);
    }
    assert.deepEqual(errors, []); await context.close();
  });
} finally {
  await browser?.close(); await application.close();
  if (process.env.TASKBOARD_E2E_REPORT) await writeFile(process.env.TASKBOARD_E2E_REPORT, JSON.stringify({ origin, backend: 'persistent SQLite / real Worker / built public CLI', results }, null, 2));
  await rm(directory, { recursive: true, force: true });
}
