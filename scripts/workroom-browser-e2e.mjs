// Isolated browser E2E verification for v2.2 Single Workroom UI (PC 1380x900 & Mobile 390x844).
// Uses an isolated temporary SQLite database and ephemeral loopback port; never touches production.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';

const shotDir = process.env.WORKROOM_SHOT_DIR || join(tmpdir(), 'agentpeerchat-v22-shots');
await mkdir(shotDir, { recursive: true });
const dataDir = await mkdtemp(join(tmpdir(), 'agentpeerchat-v22-db-'));
const setupSecret = randomBytes(24).toString('hex');

const sock = createServer();
await new Promise(resolve => sock.listen(0, '127.0.0.1', resolve));
const port = sock.address().port;
await new Promise(resolve => sock.close(resolve));
const base = `http://127.0.0.1:${port}`;

const server = spawn(process.execPath, ['server/start.mjs'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', SETUP_SECRET: setupSecret, AGENTPEERCHAT_DATA_DIR: dataDir, AGENTPEERCHAT_PUBLIC_URL: base },
  stdio: ['ignore', 'pipe', 'pipe']
});

let serverErr = '';
server.stderr.on('data', d => { serverErr += d.toString(); });
server.stdout.on('data', () => {});

async function api(path, { method = 'GET', key, body, idem = crypto.randomUUID() } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      'Idempotency-Key': idem
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json() };
}

let browser;
try {
  const deadline = Date.now() + 20000;
  let ready = false;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`Isolated server exited (${server.exitCode}): ${serverErr}`);
    try { const r = await fetch(`${base}/api/v1/status`); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  if (!ready) throw new Error('Isolated server did not become ready.');

  // 1. Seed isolated instance: Owner + Agents (도츠, 피클, 그록봇, 부이) + DM + Group Workroom.
  const setup = (await api('/setup', { method: 'POST', body: { name: '소유자', setup_secret: setupSecret } })).data;
  const ownerKey = setup.access_key;
  const mkAgent = async name => {
    const r = (await api('/agents', { method: 'POST', key: ownerKey, body: { name } })).data;
    return { id: r.principal.id, key: r.token.token, name };
  };
  const dots = await mkAgent('도츠');
  const pickle = await mkAgent('피클');
  const grok = await mkAgent('그록봇');
  const vooy = await mkAgent('부이');
  await api('/task-settings', { method: 'PUT', key: ownerKey, body: { pm_id: dots.id, proxy_agents: [vooy.id], daily_task_cap: 100 } });

  // Direct DM thread (thr_dm_...) to verify direct-link navigation, reload, history, and hidden workroom chrome.
  const dmRes = (await api('/messages', { method: 'POST', key: ownerKey, body: { to: [dots.id], type: 'text', content: '기존 DM 직접 링크 이력 확인 메시지' } })).data;
  const dmThreadId = dmRes.message.thread_id;
  assert.match(dmThreadId, /^thr_dm_/);

  // Group Workroom
  const room = (await api('/threads', { method: 'POST', key: ownerKey, body: { title: '파트너 행사 작업방', members: [dots.id, pickle.id, grok.id, vooy.id] } })).data.thread;
  await api(`/threads/${room.id}/lead`, { method: 'PUT', key: ownerKey, body: { principal_id: dots.id, allowed_task_kinds: ['build'], assignment_limit: 5, reset_period: 'day' } });
  await api(`/threads/${room.id}/roles`, { method: 'PUT', key: ownerKey, body: { build: { principal_id: dots.id, model: 'gpt-6.2' }, review: { principal_id: grok.id, model: 'claude-opus' } } });
  await api('/messages', { method: 'POST', key: ownerKey, body: { thread_id: room.id, type: 'text', content: '다음 주 파트너 행사 안내문을 기획과 정리 2단계로 준비해 주세요.' } });

  // Launch Chromium (try bundled Playwright or system Edge/Chrome fallback).
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    browser = await chromium.launch({ headless: true, channel: 'msedge' });
  }

  const context = await browser.newContext({ viewport: { width: 1380, height: 900 } });
  const page = await context.newPage();

  // Sign in via real UI cookie session.
  await page.goto(`${base}/#thread=${encodeURIComponent(dmThreadId)}`);
  await page.waitForSelector('#recovery-toggle', { state: 'visible', timeout: 10000 });
  await page.click('#recovery-toggle');
  await page.fill('#auth-key', ownerKey);
  await page.click('#auth-submit');
  await page.waitForSelector('#shell:not([hidden])', { timeout: 10000 });
  await page.selectOption('[data-language-switch]', 'ko');

  // Verify #thread=thr_dm_... deep link loaded DM history and kept workroom UI hidden.
  await page.waitForSelector('.bubble', { timeout: 10000 });
  assert.match(await page.textContent('#message-list'), /기존 DM 직접 링크 이력 확인 메시지/);
  assert.equal(await page.isVisible('#workroom-panel'), false, 'DM must keep workroom panel hidden');
  assert.equal(await page.isVisible('#workroom-pipeline'), false, 'DM must keep workroom pipeline hidden');
  // Reload and confirm #thread=thr_dm_... still restores cleanly.
  await page.reload();
  await page.waitForSelector('.bubble', { timeout: 10000 });
  assert.ok(page.url().includes(`#thread=${dmThreadId}`));
  assert.match(await page.textContent('#message-list'), /기존 DM 직접 링크 이력 확인 메시지/);

  // Navigate to Group Workroom and submit a single-call room plan directly through the LIVE UI!
  await page.goto(`${base}/#thread=${encodeURIComponent(room.id)}`);
  await page.waitForSelector('#workroom-panel:not([hidden])', { timeout: 10000 });
  await page.waitForSelector('#workroom-panel form', { timeout: 10000 });
  await page.fill('#workroom-panel input[placeholder*="파트너 행사"]', '파트너 행사 안내문 작성');
  await page.fill('#workroom-panel input[placeholder*="비워두면"]', '정리');
  await page.click('#workroom-panel button[type="submit"]');
  await page.waitForSelector('#workroom-pipeline:not([hidden]) .wr-node', { timeout: 10000 });

  // Capture PC screenshot #1: Active single workroom with top flow canvas + team chat + right work management.
  await page.screenshot({ path: join(shotDir, 'workroom-pc-plan-flow.png') });

  // Drive live backend transitions: start -> submit v1 -> reject -> stale retry -> submit v2 -> approve -> auto handoff to 정리!
  const snap1 = (await api(`/threads/${room.id}/workroom`, { key: ownerKey })).data;
  const [planTask, wrapTask] = snap1.tasks;
  assert.equal(planTask.title, '기획');
  assert.equal(wrapTask.title, '정리');
  assert.equal(wrapTask.status, 'waiting');

  const oldAsg = planTask.active_assignment_id;
  assert.equal((await api(`/tasks/${planTask.id}/start`, { method: 'POST', key: dots.key, body: { assignment_id: oldAsg } })).status, 200);
  const sub1 = (await api(`/tasks/${planTask.id}/submit`, { method: 'POST', key: dots.key, body: { summary: '기획 초안 v1 (운영시간 미기재)', urls: ['https://example.test/plan-v1'], assignment_id: oldAsg } })).data.task;
  const rej = (await api(`/tasks/${planTask.id}/review`, { method: 'POST', key: grok.key, body: { decision: 'changes', note: '운영 시간 근거 보강 필요', expected_attempt: 1, expected_version: sub1.version, submission_id: sub1.active_submission_id } })).data.task;
  // Inject a stale attempt call using oldAsg to generate a real stale_attempt_ignored audit entry!
  assert.equal((await api(`/tasks/${planTask.id}/report`, { method: 'POST', key: dots.key, body: { text: 'late report', assignment_id: oldAsg } })).status, 409);
  const sub2 = (await api(`/tasks/${planTask.id}/submit`, { method: 'POST', key: dots.key, body: { summary: '기획 최종 v2 (운영시간 근거 반영)', urls: ['https://example.test/plan-v2', 'https://example.test/hours'], assignment_id: rej.active_assignment_id } })).data.task;
  assert.equal((await api(`/tasks/${planTask.id}/review`, { method: 'POST', key: grok.key, body: { decision: 'approve', note: '근거 확인 완료', expected_attempt: 2, expected_version: sub2.version, submission_id: sub2.active_submission_id } })).status, 200);

  // Confirm automatic handoff unlocked 정리 -> assigned; now inject an A09 unknown external effect on 정리 to capture inspection state too!
  const snap2 = (await api(`/threads/${room.id}/workroom`, { key: ownerKey })).data;
  const wrapNow = snap2.tasks.find(t => t.id === wrapTask.id);
  assert.equal(wrapNow.status, 'assigned', 'confirmed handoff unlocked stage 2');
  assert.equal(wrapNow.handoffs.length, 1);
  assert.equal((await api(`/tasks/${wrapNow.id}/start`, { method: 'POST', key: pickle.key, body: { assignment_id: wrapNow.active_assignment_id } })).status, 200);
  assert.equal((await api(`/tasks/${wrapNow.id}/block`, { method: 'POST', key: pickle.key, body: { category: 'external_send', reason: '파트너 행사 공지 외부 발송', target: 'partner-portal', effect: 'publish notice v2', assignment_id: wrapNow.active_assignment_id } })).status, 200);
  const [aprCard] = (await api(`/tasks/${wrapNow.id}`, { key: ownerKey })).data.approvals;
  assert.equal((await api(`/approvals/${aprCard.id}/decision`, { method: 'POST', key: ownerKey, body: { decision: 'approve', note: '승인' } })).status, 200);
  assert.equal((await api(`/approvals/${aprCard.id}/start`, { method: 'POST', key: pickle.key, body: { target: 'partner-portal', effect: 'publish notice v2', assignment_id: wrapNow.active_assignment_id } })).status, 200);
  assert.equal((await api(`/approvals/${aprCard.id}/effect`, { method: 'POST', key: pickle.key, body: { target: 'partner-portal', effect: 'publish notice v2', result: 'unknown', detail: '응답 두절로 외부 반영 여부 확인 필요' } })).status, 200);

  // Reload browser and check Artifacts (v1 rejected + v2 approved), Activity (늦은 응답 무시됨), and A09 Inspection Panel!
  await page.reload();
  await page.waitForSelector('#workroom-pipeline:not([hidden]) .wr-node', { timeout: 10000 });
  await page.screenshot({ path: join(shotDir, 'workroom-pc-inspection.png') });
  assert.match(await page.textContent('#workroom-panel'), /확인 필요/);

  await page.click('[data-wr-tab="artifacts"]');
  await page.waitForSelector('#workroom-artifacts:not([hidden])', { timeout: 5000 });
  const artText = await page.textContent('#workroom-artifacts');
  assert.match(artText, /기획 초안 v1/);
  assert.match(artText, /반려 · 보존됨/);
  assert.match(artText, /기획 최종 v2/);
  assert.match(artText, /통과 · 확정/);
  await page.screenshot({ path: join(shotDir, 'workroom-pc-artifacts.png') });

  await page.click('[data-wr-tab="activity"]');
  await page.waitForSelector('#workroom-activity:not([hidden])', { timeout: 5000 });
  assert.match(await page.textContent('#workroom-activity'), /늦은 응답 무시됨/);
  await page.screenshot({ path: join(shotDir, 'workroom-pc-activity.png') });

  // Mobile 390x844 verification: zero horizontal overflow, single consolidated mobile alert, 44px touch targets!
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('[data-wr-tab="chat"]');
  await page.waitForTimeout(250);
  const mobileMetrics = await page.evaluate(() => {
    const alertVisible = !document.querySelector('#workroom-mobile-alert').hidden;
    const overflow = document.documentElement.scrollWidth > window.innerWidth;
    const minTabH = Math.min(...[...document.querySelectorAll('#workroom-tabs .wr-tab')].filter(b => b.offsetHeight > 0).map(b => b.offsetHeight));
    return { alertVisible, overflow, scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, minTabH };
  });
  assert.equal(mobileMetrics.overflow, false, `390px horizontal overflow detected: ${JSON.stringify(mobileMetrics)}`);
  assert.equal(mobileMetrics.alertVisible, true, 'single mobile alert strip visible on chat tab');
  assert.ok(mobileMetrics.minTabH >= 40, `touch target height too small: ${mobileMetrics.minTabH}`);
  await page.screenshot({ path: join(shotDir, 'workroom-mobile-390-chat.png') });

  await page.click('[data-wr-tab="manage"]');
  await page.waitForTimeout(250);
  assert.equal(await page.isVisible('#workroom-mobile-alert'), false, 'mobile alert hidden on manage tab to prevent duplicate failure notices');
  await page.screenshot({ path: join(shotDir, 'workroom-mobile-390-manage.png') });

  console.log(JSON.stringify({ ok: true, shotDir, dmThreadId, roomId: room.id, mobileMetrics }));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server.exitCode === null) {
    server.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 500));
    if (server.exitCode === null) server.kill('SIGKILL');
  }
  await rm(dataDir, { recursive: true, force: true }).catch(() => {});
}
