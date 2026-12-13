// Isolated browser E2E & bidirectional tab regression suite for v2.2 Single Workroom UI (PC 1380x900 & Mobile 390x844).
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
const dbPath = join(dataDir, 'workroom.sqlite');
const setupSecret = randomBytes(24).toString('hex');

const sock = createServer();
await new Promise(resolve => sock.listen(0, '127.0.0.1', resolve));
const port = sock.address().port;
await new Promise(resolve => sock.close(resolve));
const base = `http://127.0.0.1:${port}`;

const server = spawn(process.execPath, ['server/start.mjs'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', SETUP_SECRET: setupSecret, AGENTPEERCHAT_DATABASE: dbPath, AGENTPEERCHAT_PUBLIC_URL: base },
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

async function assertTabSynced(page, expectedTab, { checkFocus = true, isMobile = false } = {}) {
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const state = await page.evaluate(({ tab, mobile }) => {
    const btns = [...document.querySelectorAll('#workroom-tabs [data-wr-tab]')].filter(b => b.offsetWidth > 0 && b.offsetHeight > 0);
    const tabsInfo = btns.map(b => ({
      tab: b.dataset.wrTab,
      activeClass: b.classList.contains('active'),
      ariaSelected: b.getAttribute('aria-selected'),
      borderBottomColor: getComputedStyle(b).borderBottomColor,
      focused: document.activeElement === b
    }));
    const paneVisible = id => {
      const n = document.querySelector(id);
      return Boolean(n && !n.hidden && getComputedStyle(n).display !== 'none');
    };
    return {
      tabsInfo,
      chatVisible: paneVisible('#message-list'),
      composeVisible: paneVisible('#compose-form'),
      artifactsVisible: paneVisible('#workroom-artifacts'),
      activityVisible: paneVisible('#workroom-activity'),
      managePaneVisible: paneVisible('#workroom-manage-pane'),
      replyLimitVisible: paneVisible('#reply-limit'),
      isMobile: mobile,
      expectedTab: tab
    };
  }, { tab: expectedTab, mobile: isMobile });

  for (const t of state.tabsInfo) {
    const shouldBeActive = t.tab === expectedTab;
    assert.equal(t.activeClass, shouldBeActive, `tab=${t.tab} activeClass mismatch on ${expectedTab}`);
    assert.equal(t.ariaSelected, String(shouldBeActive), `tab=${t.tab} aria-selected mismatch on ${expectedTab}`);
    if (shouldBeActive) {
      assert.equal(t.borderBottomColor, 'rgb(125, 139, 255)', `active tab ${t.tab} underline color mismatch: ${t.borderBottomColor}`);
      if (checkFocus) assert.equal(t.focused, true, `active tab ${t.tab} should hold focus after click`);
    } else {
      assert.equal(t.borderBottomColor, 'rgba(0, 0, 0, 0)', `inactive tab ${t.tab} must not keep underline: ${t.borderBottomColor}`);
    }
  }
  assert.equal(state.chatVisible, expectedTab === 'chat', `chat pane visibility mismatch on ${expectedTab}`);
  assert.equal(state.composeVisible, expectedTab === 'chat', `composer visibility mismatch on ${expectedTab}`);
  assert.equal(state.artifactsVisible, expectedTab === 'artifacts', `artifacts pane visibility mismatch on ${expectedTab}`);
  assert.equal(state.activityVisible, expectedTab === 'activity', `activity pane visibility mismatch on ${expectedTab}`);
  assert.equal(state.managePaneVisible, isMobile && expectedTab === 'manage', `mobile manage pane visibility mismatch on ${expectedTab}`);
  if (expectedTab !== 'chat') {
    assert.equal(state.replyLimitVisible, false, `non-chat tab ${expectedTab} must hide #reply-limit bottom bar`);
  }
  return state;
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

  const dmRes = (await api('/messages', { method: 'POST', key: ownerKey, body: { to: [dots.id], type: 'text', content: '기존 DM 직접 링크 이력 확인 메시지' } })).data;
  const dmThreadId = dmRes.message.thread_id;
  assert.match(dmThreadId, /^thr_dm_/);

  const room = (await api('/threads', { method: 'POST', key: ownerKey, body: { title: '파트너 행사 작업방', members: [dots.id, pickle.id, grok.id, vooy.id] } })).data.thread;
  await api(`/threads/${room.id}/lead`, { method: 'PUT', key: ownerKey, body: { principal_id: dots.id, allowed_task_kinds: ['build'], assignment_limit: 5, reset_period: 'day' } });
  await api(`/threads/${room.id}/roles`, { method: 'PUT', key: ownerKey, body: { build: { principal_id: dots.id, model: 'gpt-6.2' }, review: { principal_id: grok.id, model: 'claude-opus' } } });
  await api('/messages', { method: 'POST', key: ownerKey, body: { thread_id: room.id, type: 'text', content: '다음 주 파트너 행사 안내문을 기획과 정리 2단계로 준비해 주세요.' } });

  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    browser = await chromium.launch({ headless: true, channel: 'msedge' });
  }

  const context = await browser.newContext({ viewport: { width: 1380, height: 900 } });
  const page = await context.newPage();

  await page.goto(`${base}/#thread=${encodeURIComponent(dmThreadId)}`);
  await page.waitForSelector('#recovery-toggle', { state: 'visible', timeout: 10000 });
  await page.click('#recovery-toggle');
  await page.fill('#auth-key', ownerKey);
  await page.click('#auth-submit');
  await page.waitForSelector('#shell:not([hidden])', { timeout: 10000 });
  await page.selectOption('[data-language-switch]', 'ko');

  // Verify profile name/role deduplication when owner name === '소유자'
  assert.equal(await page.isVisible('#my-role'), false, 'Duplicate #my-role label must hide when identical to #my-name');

  // Verify #thread=thr_dm_... deep link & reload
  await page.waitForSelector('.bubble', { timeout: 10000 });
  assert.match(await page.textContent('#message-list'), /기존 DM 직접 링크 이력 확인 메시지/);
  assert.equal(await page.isVisible('#workroom-panel'), false, 'DM must keep workroom panel hidden');
  assert.equal(await page.isVisible('#workroom-pipeline'), false, 'DM must keep workroom pipeline hidden');
  await page.reload();
  await page.waitForSelector('.bubble', { timeout: 10000 });
  assert.ok(page.url().includes(`#thread=${dmThreadId}`));
  assert.match(await page.textContent('#message-list'), /기존 DM 직접 링크 이력 확인 메시지/);

  // Navigate to Group Workroom and submit a 3-stage parallel-capable room plan via LIVE UI (+ 단계 추가 + draft preservation!)
  await page.goto(`${base}/#thread=${encodeURIComponent(room.id)}`);
  await page.waitForSelector('#workroom-panel:not([hidden]) form', { timeout: 10000 });
  await page.fill('#workroom-panel input[placeholder*="파트너 행사"]', '파트너 행사 안내문 작성');
  await page.fill('#workroom-panel input[placeholder*="비워두면"]', '정리');
  // Test N-stage (+ 단계 추가) and draft preservation across a live snapshot refresh!
  await page.click('#workroom-panel button:has-text("+ 단계 추가")');
  await page.waitForSelector('#workroom-panel [data-stage-index="2"]', { timeout: 5000 });
  await page.fill('#workroom-panel [data-stage-index="2"] input[type="text"], #workroom-panel [data-stage-index="2"] input:not([type])', '최종 검수');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(200);
  const preservedGoal = await page.inputValue('#workroom-panel input[placeholder*="파트너 행사"]');
  assert.equal(preservedGoal, '파트너 행사 안내문 작성', 'Plan form draft must survive live snapshot refresh');
  // Remove stage 3 back to 2 stages for clean visual flow, proving dynamic add/remove works end-to-end
  await page.click('#workroom-panel [data-stage-index="2"] button:has-text("삭제")');
  await page.click('#workroom-panel button[type="submit"]');
  await page.waitForSelector('#workroom-pipeline:not([hidden]) .wr-node', { timeout: 10000 });

  // Verify toast does not overlap bottom composer
  const toastRect = await page.evaluate(() => {
    const t = document.querySelector('#toast');
    if (!t || t.hidden) return null;
    const r = t.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom };
  });
  if (toastRect) assert.ok(toastRect.top < 140, `Toast should sit near topbar, got top=${toastRect.top}`);
  await page.screenshot({ path: join(shotDir, 'workroom-pc-plan-flow.png') });

  // Drive live backend transitions: start -> progress -> submit v1 -> reject -> stale report -> submit v2 -> approve -> handoff -> block -> approve -> effect unknown
  const snap1 = (await api(`/threads/${room.id}/workroom`, { key: ownerKey })).data;
  const [planTask, wrapTask] = snap1.tasks;
  const oldAsg = planTask.active_assignment_id;
  assert.equal((await api(`/tasks/${planTask.id}/start`, { method: 'POST', key: dots.key, body: { assignment_id: oldAsg } })).status, 200);
  assert.equal((await api(`/tasks/${planTask.id}/report`, { method: 'POST', key: dots.key, body: { text: '행사 일정 초안 정리 중', assignment_id: oldAsg } })).status, 200);
  const sub1 = (await api(`/tasks/${planTask.id}/submit`, { method: 'POST', key: dots.key, body: { summary: '기획 초안 v1 (운영시간 미기재)', urls: ['https://example.test/plan-v1'], assignment_id: oldAsg } })).data.task;
  const rej = (await api(`/tasks/${planTask.id}/review`, { method: 'POST', key: grok.key, body: { decision: 'changes', note: '운영 시간 근거 보강 필요', expected_attempt: 1, expected_version: sub1.version, submission_id: sub1.active_submission_id } })).data.task;
  assert.equal((await api(`/tasks/${planTask.id}/report`, { method: 'POST', key: dots.key, body: { text: 'late report', assignment_id: oldAsg } })).status, 409);
  const sub2 = (await api(`/tasks/${planTask.id}/submit`, { method: 'POST', key: dots.key, body: { summary: '기획 최종 v2 (운영시간 근거 반영)', urls: ['https://example.test/plan-v2', 'https://example.test/hours'], assignment_id: rej.active_assignment_id } })).data.task;
  assert.equal((await api(`/tasks/${planTask.id}/review`, { method: 'POST', key: grok.key, body: { decision: 'approve', note: '근거 확인 완료', expected_attempt: 2, expected_version: sub2.version, submission_id: sub2.active_submission_id } })).status, 200);

  const snap2 = (await api(`/threads/${room.id}/workroom`, { key: ownerKey })).data;
  const wrapNow = snap2.tasks.find(t => t.id === wrapTask.id);
  assert.equal(wrapNow.status, 'assigned');
  assert.equal((await api(`/tasks/${wrapNow.id}/start`, { method: 'POST', key: pickle.key, body: { assignment_id: wrapNow.active_assignment_id } })).status, 200);
  assert.equal((await api(`/tasks/${wrapNow.id}/block`, { method: 'POST', key: pickle.key, body: { category: 'external_send', reason: '파트너 행사 공지 외부 발송', target: 'partner-portal', effect: 'publish notice v2', assignment_id: wrapNow.active_assignment_id } })).status, 200);
  const [aprCard] = (await api(`/tasks/${wrapNow.id}`, { key: ownerKey })).data.approvals;
  assert.equal((await api(`/approvals/${aprCard.id}/decision`, { method: 'POST', key: ownerKey, body: { decision: 'approve', note: '승인' } })).status, 200);
  assert.equal((await api(`/approvals/${aprCard.id}/start`, { method: 'POST', key: pickle.key, body: { target: 'partner-portal', effect: 'publish notice v2', assignment_id: wrapNow.active_assignment_id } })).status, 200);
  assert.equal((await api(`/approvals/${aprCard.id}/effect`, { method: 'POST', key: pickle.key, body: { target: 'partner-portal', effect: 'publish notice v2', result: 'unknown', detail: '응답 두절로 외부 반영 여부 확인 필요', assignment_id: wrapNow.active_assignment_id } })).status, 200);

  // Reload to pull fresh DM previews, artifacts, activity, and inspection state
  await page.reload();
  await page.waitForSelector('#workroom-pipeline:not([hidden]) .wr-node', { timeout: 10000 });
  await assertTabSynced(page, 'chat', { checkFocus: false });

  // Blocker ④: DM list previews must show natural Korean and ZERO raw [APPROVED]/[REVIEW]/[TASK] or raw IDs
  const threadListText = await page.textContent('#thread-list');
  assert.doesNotMatch(threadListText, /\[(APPROVED|REVIEW|TASK|CHANGES|REJECTED|WAKE)\b/, `DM list leaked raw tag: ${threadListText}`);
  assert.doesNotMatch(threadListText, /\b(tsk|apr|wak|goal)_[a-zA-Z0-9]+/, `DM list leaked raw ID: ${threadListText}`);
  assert.match(threadListText, /외부 실행 승인|검토 요청|작업 배정/);

  // Blocker ③ (delegation card): Korean '구현' instead of raw 'build' outside collapsed <details>
  const panelVisibleText = await page.evaluate(() => {
    const clone = document.querySelector('#workroom-panel').cloneNode(true);
    clone.querySelectorAll('details').forEach(d => d.remove());
    return clone.textContent || '';
  });
  assert.match(panelVisibleText, /확인 필요/);
  assert.match(panelVisibleText, /허용 종류: 구현/);
  assert.doesNotMatch(panelVisibleText, /\bbuild\b/, `Delegation card leaked raw 'build': ${panelVisibleText}`);
  await page.screenshot({ path: join(shotDir, 'workroom-pc-inspection.png') });

  // Blocker ②: Bidirectional PC tab clicks (chat -> artifacts -> activity -> artifacts -> chat)
  await page.click('[data-wr-tab="artifacts"]');
  await assertTabSynced(page, 'artifacts');
  const artText = await page.textContent('#workroom-artifacts');
  assert.match(artText, /기획 초안 v1/);
  assert.match(artText, /반려 · 보존됨/);
  assert.match(artText, /기획 최종 v2/);
  assert.match(artText, /통과 · 확정/);
  await page.screenshot({ path: join(shotDir, 'workroom-pc-artifacts.png') });

  await page.click('[data-wr-tab="activity"]');
  await assertTabSynced(page, 'activity');
  // Blocker ③ (activity & audit cards): Korean labels outside collapsed <details>, raw tech values inside <details>
  const actVisibleText = await page.evaluate(() => {
    const clone = document.querySelector('#workroom-activity').cloneNode(true);
    clone.querySelectorAll('details').forEach(d => d.remove());
    return clone.textContent || '';
  });
  assert.match(actVisibleText, /늦은 응답 무시됨/);
  assert.match(actVisibleText, /진행 보고/);
  assert.match(actVisibleText, /외부 실행 승인/);
  assert.match(actVisibleText, /외부 실행 결과 불명/);
  assert.doesNotMatch(actVisibleText, /\b(progress|approved|blocked|effect unknown|report|submitted|assigned|changes_requested)\b/i, `Activity tab leaked raw English label: ${actVisibleText}`);
  await page.screenshot({ path: join(shotDir, 'workroom-pc-activity.png') });

  // Bidirectional return: activity -> artifacts -> chat
  await page.click('[data-wr-tab="artifacts"]');
  await assertTabSynced(page, 'artifacts');
  await page.click('[data-wr-tab="chat"]');
  await assertTabSynced(page, 'chat');

  // Blocker ① + Mobile polish (390x844): 4 tabs always accessible below header & pipeline; body-only switching
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await assertTabSynced(page, 'chat', { checkFocus: false, isMobile: true });

  const mobileMetrics = await page.evaluate(() => {
    const alertVisible = !document.querySelector('#workroom-mobile-alert').hidden;
    const overflow = document.documentElement.scrollWidth > window.innerWidth;
    const visibleTabs = [...document.querySelectorAll('#workroom-tabs .wr-tab')].filter(b => b.offsetHeight > 0);
    const minTabH = Math.min(...visibleTabs.map(b => b.offsetHeight));
    const msgRect = document.querySelector('#message-list').getBoundingClientRect();
    return { alertVisible, overflow, scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, visibleTabCount: visibleTabs.length, minTabH, chatVisibleHeight: Math.round(msgRect.height) };
  });
  assert.equal(mobileMetrics.overflow, false, `390px horizontal overflow: ${JSON.stringify(mobileMetrics)}`);
  assert.equal(mobileMetrics.alertVisible, true, 'single mobile alert visible on chat tab');
  assert.equal(mobileMetrics.visibleTabCount, 4, 'all 4 tabs must be visible on 390px');
  assert.ok(mobileMetrics.minTabH >= 40, `touch target too small: ${mobileMetrics.minTabH}`);
  assert.ok(mobileMetrics.chatVisibleHeight >= 220, `mobile chat area too small: ${mobileMetrics.chatVisibleHeight}px`);
  await page.screenshot({ path: join(shotDir, 'workroom-mobile-390-chat.png') });

  // Enter inspection via mobile alert strip ('점검 열기') -> verify pipeline & all 4 tabs stay UNCOVERED above manage pane!
  await page.click('#workroom-mobile-alert button');
  await assertTabSynced(page, 'manage', { checkFocus: false, isMobile: true });
  assert.equal(await page.isVisible('#workroom-mobile-alert'), false, 'mobile alert hidden on manage tab');

  const mobileLayout = await page.evaluate(() => {
    const header = document.querySelector('.chat-header').getBoundingClientRect();
    const pipe = document.querySelector('#workroom-pipeline').getBoundingClientRect();
    const tabs = document.querySelector('#workroom-tabs').getBoundingClientRect();
    const manage = document.querySelector('#workroom-manage-pane').getBoundingClientRect();
    const hitTests = [...document.querySelectorAll('#workroom-tabs [data-wr-tab]')].map(btn => {
      const r = btn.getBoundingClientRect();
      const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { tab: btn.dataset.wrTab, hitOk: Boolean(topEl && (topEl === btn || btn.contains(topEl))) };
    });
    return {
      headerBottom: Math.round(header.bottom),
      pipeTop: Math.round(pipe.top),
      pipeBottom: Math.round(pipe.bottom),
      tabsTop: Math.round(tabs.top),
      tabsBottom: Math.round(tabs.bottom),
      manageTop: Math.round(manage.top),
      manageHeight: Math.round(manage.height),
      hitTests
    };
  });
  assert.ok(mobileLayout.pipeTop >= mobileLayout.headerBottom - 1, `Pipeline overlaps header: ${JSON.stringify(mobileLayout)}`);
  assert.ok(mobileLayout.tabsTop >= mobileLayout.pipeBottom - 1, `Tabs overlap pipeline: ${JSON.stringify(mobileLayout)}`);
  assert.ok(mobileLayout.manageTop >= mobileLayout.tabsBottom - 1, `Manage pane covers tabs: ${JSON.stringify(mobileLayout)}`);
  assert.ok(mobileLayout.manageHeight >= 280, `Manage pane too short: ${JSON.stringify(mobileLayout)}`);
  for (const h of mobileLayout.hitTests) {
    assert.equal(h.hitOk, true, `Mobile tab ${h.tab} is covered by an overlay!`);
  }
  await page.screenshot({ path: join(shotDir, 'workroom-mobile-390-manage.png') });

  // From manage (inspection open!), navigate directly to Artifacts -> Activity -> Manage -> Close button back to Chat!
  await page.click('[data-wr-tab="artifacts"]');
  await assertTabSynced(page, 'artifacts', { isMobile: true });
  await page.screenshot({ path: join(shotDir, 'workroom-mobile-390-artifacts.png') });

  await page.click('[data-wr-tab="activity"]');
  await assertTabSynced(page, 'activity', { isMobile: true });

  await page.click('[data-wr-tab="manage"]');
  await assertTabSynced(page, 'manage', { isMobile: true });

  await page.click('#workroom-manage-pane .wr-mobile-close-btn');
  await assertTabSynced(page, 'chat', { checkFocus: false, isMobile: true });

  console.log(JSON.stringify({ ok: true, shotDir, dmThreadId, roomId: room.id, mobileMetrics, mobileLayout }));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server.exitCode === null) {
    server.kill('SIGTERM');
    await new Promise(r => { server.once('exit', r); setTimeout(r, 3000); });
  }
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
