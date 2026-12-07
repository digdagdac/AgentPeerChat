import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  TASK_STATUSES,
  AVAILABILITY_STATES,
  normalizeList,
  normalizeSettings,
  normalizeFallbacks,
  normalizeAvailabilityItem,
  deriveTaskBadges,
  parseJsonArray,
  safeExternalUrl,
  computeGoalProgress,
  groupTasksByStatus,
  taskActionsFor,
  statusMeta,
  goalStatusMeta,
  approvalCategoryMeta,
  availabilityStateMeta,
  eventKindLabel,
  createTaskBoard
} from '../public/task-board.js';
import { createTaskBoardHost } from '../public/task-board-loader.js';
import { setLanguage, t } from '../public/i18n.js';

test('list and settings normalizers handle all contract response shapes safely', () => {
  assert.deepEqual(normalizeList({ items: [{ id: 'g1' }] }, 'goals'), [{ id: 'g1' }]);
  assert.deepEqual(normalizeList({ goals: [{ id: 'g2' }] }, 'goals'), [{ id: 'g2' }]);
  assert.deepEqual(normalizeList([{ id: 'g3' }]), [{ id: 'g3' }]);
  assert.deepEqual(normalizeList(null, 'goals'), []);

  assert.deepEqual(normalizeSettings({
    pm_id: 'agt_pm', paused: 1, daily_task_cap: 15,
    fallbacks: '{"agt_a":["agt_b","agt_a","agt_b"]}', handoff_minutes: 45, proxy_agents: '["agt_muse"]',
    updated_at: '2026-01-01T00:00:00Z'
  }), {
    pm_id: 'agt_pm', paused: true, daily_task_cap: 15,
    fallbacks: { agt_a: ['agt_b'] }, handoff_minutes: 45, proxy_agents: ['agt_muse'],
    updated_at: '2026-01-01T00:00:00Z'
  });
  assert.deepEqual(normalizeSettings({ settings: { pm_id: '', paused: 0, daily_task_cap: 0 } }), {
    pm_id: null, paused: false, daily_task_cap: 0,
    fallbacks: {}, handoff_minutes: 60, proxy_agents: [],
    updated_at: null
  });
  assert.equal(normalizeSettings({ daily_task_cap: 1200 }).daily_task_cap, 1200);
  assert.equal(normalizeSettings({ daily_task_cap: -1 }).daily_task_cap, 20);
  assert.equal(normalizeSettings({ daily_task_cap: 1.5 }).daily_task_cap, 20);
  assert.equal(normalizeSettings({ handoff_minutes: -5 }).handoff_minutes, 60);
  assert.deepEqual(normalizeFallbacks({ a: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] }), { a: ['b', 'c', 'd', 'e', 'f', 'g'] });

  const pastIso = '2020-01-01T00:00:00.000Z';
  const futureIso = '2099-01-01T00:00:00.000Z';
  assert.equal(normalizeAvailabilityItem({ principal_id: 'agt_a', name: 'A', state: 'limited', until: pastIso }).effective_state, 'available');
  assert.equal(normalizeAvailabilityItem({ principal_id: 'agt_a', name: 'A', state: 'limited', until: futureIso }).effective_state, 'limited');
  assert.equal(Object.keys(AVAILABILITY_STATES).length, 3);
  assert.equal(availabilityStateMeta('limited').label, '한도');

  assert.deepEqual(parseJsonArray(['a', 'b']), ['a', 'b']);
  assert.deepEqual(parseJsonArray('["tsk_1","tsk_2"]'), ['tsk_1', 'tsk_2']);
  assert.deepEqual(parseJsonArray('not-json'), []);
  assert.deepEqual(parseJsonArray(null), []);
});

test('safeExternalUrl accepts only http/https URLs and rejects unsafe schemes or paths', () => {
  assert.equal(safeExternalUrl('https://github.com/org/repo/pull/1'), 'https://github.com/org/repo/pull/1');
  assert.equal(safeExternalUrl('http://localhost:3000/test'), 'http://localhost:3000/test');
  assert.equal(safeExternalUrl('javascript:alert(1)'), null);
  assert.equal(safeExternalUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(safeExternalUrl('/home/ubuntu/projects/safeeats'), null);
  assert.equal(safeExternalUrl(''), null);
});

test('computeGoalProgress and groupTasksByStatus aggregate contract statuses accurately', () => {
  const goal = { id: 'goal_1', status: 'active' };
  const tasks = [
    { id: 'tsk_1', goal_id: 'goal_1', status: 'done' },
    { id: 'tsk_2', goal_id: 'goal_1', status: 'in_progress' },
    { id: 'tsk_3', goal_id: 'goal_1', status: 'failed' },
    { id: 'tsk_4', goal_id: 'goal_1', status: 'cancelled' },
    { id: 'tsk_5', goal_id: 'goal_2', status: 'done' }
  ];
  assert.deepEqual(computeGoalProgress(goal, tasks), { done: 1, total: 4, active: 1, failed: 1, cancelled: 1 });
  assert.deepEqual(computeGoalProgress({ id: 'goal_3', done_count: 2, task_count: 5 }, tasks), { done: 2, total: 5, active: 3, failed: 0, cancelled: 0 });

  const cols = groupTasksByStatus(tasks);
  assert.equal(TASK_STATUSES.length, 9);
  assert.ok(cols.some(c => c.key === 'in_progress' && c.tasks.length === 1));
  assert.ok(cols.some(c => c.key === 'done' && c.tasks.length === 2));
  assert.ok(cols.some(c => c.key === 'failed' && c.tasks.length === 1));
  assert.ok(cols.some(c => c.key === 'cancelled' && c.tasks.length === 1));
  // paused has 0 tasks and is non-core, so omitted until present
  assert.equal(cols.some(c => c.key === 'paused'), false);
});

test('taskActionsFor enforces contract transition permissions for owner, PM, and regular agent', () => {
  const owner = { id: 'hum_owner', kind: 'owner' };
  const pm = { id: 'agt_pm', kind: 'agent' };
  const worker = { id: 'agt_worker', kind: 'agent' };
  const goal = { id: 'goal_1', pm_id: 'agt_pm' };

  assert.deepEqual(taskActionsFor({ status: 'assigned' }, owner, goal), {
    canPause: true, canResume: false, canCancel: true, canReassign: true, canChangeReviewer: true
  });
  assert.deepEqual(taskActionsFor({ status: 'in_progress' }, owner, goal), {
    canPause: true, canResume: false, canCancel: true, canReassign: true, canChangeReviewer: true
  });
  assert.deepEqual(taskActionsFor({ status: 'in_progress' }, owner, goal, { v2: false }), {
    canPause: true, canResume: false, canCancel: true, canReassign: false, canChangeReviewer: false
  });
  assert.deepEqual(taskActionsFor({ status: 'in_review' }, owner, goal), {
    canPause: true, canResume: false, canCancel: true, canReassign: true, canChangeReviewer: true
  });
  assert.deepEqual(taskActionsFor({ status: 'paused' }, owner, goal), {
    canPause: false, canResume: true, canCancel: true, canReassign: false, canChangeReviewer: true
  });
  assert.deepEqual(taskActionsFor({ status: 'failed' }, owner, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: true, canChangeReviewer: false
  });
  assert.deepEqual(taskActionsFor({ status: 'done' }, owner, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: false, canChangeReviewer: false
  });
  assert.deepEqual(taskActionsFor({ status: 'failed' }, pm, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: true, canChangeReviewer: false
  });
  assert.deepEqual(taskActionsFor({ status: 'assigned' }, worker, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: false, canChangeReviewer: false
  });
});

test('status, goal, approval category, and event kind labels cover contract values', () => {
  assert.equal(statusMeta('awaiting_approval').label, '승인 대기');
  assert.equal(goalStatusMeta('planning').label, '계획 중');
  assert.equal(approvalCategoryMeta('external_send').label, '외부 전송');
  assert.equal(eventKindLabel('goal_planned'), '계획 완료');
  assert.equal(eventKindLabel('changes_requested'), '수정 요청');
  assert.equal(eventKindLabel('reviewer_changed'), '검토자 변경');
  assert.equal(eventKindLabel('stalled'), '멈춤');
});

test('deriveTaskBadges computes handoff, proxy submission, and stalled badges from task events', () => {
  const names = { agt_pm: 'PM Bot', agt_codex: 'Codex' };
  const resolve = id => names[id] ?? id;

  assert.deepEqual(
    deriveTaskBadges({ status: 'assigned' }, [
      { seq: 1, kind: 'created', data: {} },
      { seq: 2, kind: 'reassigned', data: { auto: true, from: 'agt_codex', reason: 'unavailable' } }
    ], resolve).map(b => b.kind),
    ['handoff']
  );

  // Manual reassign after auto reassign clears handoff badge
  assert.deepEqual(
    deriveTaskBadges({ status: 'assigned' }, [
      { seq: 1, kind: 'reassigned', data: { auto: true, from: 'agt_codex' } },
      { seq: 2, kind: 'reassigned', data: { auto: false } }
    ], resolve),
    []
  );

  // Proxy submit badge includes resolved proxy actor name
  const proxyBadges = deriveTaskBadges({ status: 'in_review' }, [
    { seq: 3, kind: 'submitted', data: JSON.stringify({ proxy_by: 'agt_pm', author: 'agt_muse' }) }
  ], resolve);
  assert.equal(proxyBadges.length, 1);
  assert.equal(proxyBadges[0].kind, 'proxy');
  assert.equal(proxyBadges[0].proxyName, 'PM Bot');

  // Stalled badge renders until a resolving event occurs or task becomes terminal
  assert.deepEqual(
    deriveTaskBadges({ status: 'in_progress' }, [
      { seq: 1, kind: 'started', data: {} },
      { seq: 2, kind: 'stalled', data: { reason: 'no_fallback' } }
    ], resolve).map(b => b.kind),
    ['stalled']
  );
  assert.deepEqual(
    deriveTaskBadges({ status: 'in_progress' }, [
      { seq: 2, kind: 'stalled', data: { reason: 'no_fallback' } },
      { seq: 3, kind: 'progress', data: {} }
    ], resolve),
    []
  );
  assert.deepEqual(
    deriveTaskBadges({ status: 'done' }, [
      { seq: 2, kind: 'stalled', data: { reason: 'no_fallback' } }
    ], resolve),
    []
  );
});

test('index.html, app.js, sw.js, and pwa-assets.js wire Tasks view, deep links, and offline cache', async () => {
  const [html, app, sw, pwaAssets] = await Promise.all([
    readFile('public/index.html', 'utf8'),
    readFile('public/app.js', 'utf8'),
    readFile('public/sw.js', 'utf8'),
    readFile('public/pwa-assets.js', 'utf8')
  ]);
  assert.match(html, /href="\/task-board\.css"/);
  assert.match(html, /data-view="tasks"/);
  assert.match(html, /id="tasks-nav-badge"/);
  assert.match(html, /id="tasks-menu-badge"/);
  assert.match(html, /id="tasks"[^>]*hidden/);

  assert.match(app, /createTaskBoard/);
  assert.match(app, /parameters\.get\('task'\)/);
  assert.match(app, /parameters\.get\('goal'\)/);
  assert.match(app, /consumePendingTask/);
  assert.match(app, /consumePendingGoal/);

  assert.match(sw, /data\.url/);
  assert.match(sw, /notificationclick/);
  assert.match(sw, /resolved\.origin===self\.location\.origin/);

  assert.match(pwaAssets, /\/task-board\.js/);
  assert.match(pwaAssets, /\/task-board\.css/);
  assert.match(pwaAssets, /\/task-board-loader\.js/);
});

function createMockDom() {
  class MockElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = '';
      this.children = [];
      this.parentNode = null;
      this.hidden = false;
      this.disabled = false;
      this.type = '';
      this.value = '';
      this.checked = false;
      this.dataset = {};
      this.style = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this._text = '';
      const self = this;
      this.classList = {
        _set() { return new Set(self.className.split(/\s+/).filter(Boolean)); },
        add(...names) { const s = this._set(); for (const n of names) s.add(n); self.className = [...s].join(' '); },
        remove(...names) { const s = this._set(); for (const n of names) s.delete(n); self.className = [...s].join(' '); },
        toggle(name, force) {
          const s = this._set();
          const on = force === undefined ? !s.has(name) : Boolean(force);
          if (on) s.add(name); else s.delete(name);
          self.className = [...s].join(' ');
        },
        contains(name) { return this._set().has(name); }
      };
    }
    get childNodes() { return this.children; }
    get childElementCount() { return this.children.length; }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map(c => c.textContent).join('');
    }
    set textContent(value) {
      this.children = [];
      this._text = value === null || value === undefined ? '' : String(value);
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        const child = typeof n === 'string' ? Object.assign(new MockElement('#text'), { _text: n }) : n;
        child.parentNode = this;
        this.children.push(child);
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(event) {
      for (const fn of this.listeners.get(event.type) ?? []) fn(event);
    }
    click() { this.dispatchEvent({ type: 'click', preventDefault() {} }); }
    focus() {}
    contains(node) {
      if (node === this) return true;
      return this.children.some(c => c.contains?.(node));
    }
    find(predicate) {
      if (predicate(this)) return this;
      for (const c of this.children) {
        const hit = c.find?.(predicate);
        if (hit) return hit;
      }
      return null;
    }
    findAll(predicate, out = []) {
      if (predicate(this)) out.push(this);
      for (const c of this.children) c.findAll?.(predicate, out);
      return out;
    }
  }

  class MockOption extends MockElement {
    constructor(text, value = text) {
      super('option');
      this._text = String(text ?? '');
      this.value = String(value ?? '');
    }
  }

  const docListeners = new Map();
  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: { lang: 'en-US' },
    createElement: tag => new MockElement(tag),
    createTreeWalker: () => ({ nextNode: () => null }),
    querySelectorAll: () => [],
    dispatchEvent() {},
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };
  return { MockElement, MockOption, doc };
}

async function withMockBrowser(run) {
  const prev = {
    document: globalThis.document,
    Option: globalThis.Option,
    NodeFilter: globalThis.NodeFilter,
    CustomEvent: globalThis.CustomEvent,
    location: globalThis.location,
    history: globalThis.history
  };
  const { MockElement, MockOption, doc } = createMockDom();
  globalThis.document = doc;
  globalThis.Option = MockOption;
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  globalThis.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  globalThis.location = { pathname: '/', search: '', hash: '', reload() {} };
  globalThis.history = { replaceState() {} };
  try {
    return await run({ MockElement, doc });
  } finally {
    globalThis.document = prev.document;
    globalThis.Option = prev.Option;
    globalThis.NodeFilter = prev.NodeFilter;
    globalThis.CustomEvent = prev.CustomEvent;
    globalThis.location = prev.location;
    globalThis.history = prev.history;
    setLanguage('en');
  }
}

test('task board host never renders blank on load failure, translates via t(), and recovers on retry', async () => {
  await withMockBrowser(async ({ MockElement }) => {
    setLanguage('en');
    const root = new MockElement('main');
    const specifiers = [];
    let shouldFail = true;
    let startedCount = 0;

    const host = createTaskBoardHost({
      root,
      t,
      loadModule: async specifier => {
        specifiers.push(specifier);
        if (shouldFail) throw new Error('Failed to fetch module');
        return {
          createTaskBoard: ({ root: mount }) => ({
            start() { startedCount++; mount.replaceChildren(Object.assign(new MockElement('div'), { textContent: 'Board ready' })); },
            stop() {},
            reset() {},
            refreshBadge() {},
            onRealtimeEvent() {},
            setRealtimeState() {},
            availabilityChanged() {},
            openTask() {},
            openGoal() {},
            render() {}
          })
        };
      }
    });

    host.start();
    // Immediately shows loading feedback before dynamic import settles (never blank).
    assert.ok(root.childElementCount > 0);
    assert.match(root.textContent, /Loading tasks/);

    await new Promise(r => setTimeout(r, 0));
    const alertBox = root.find(n => n.getAttribute?.('role') === 'alert');
    assert.ok(alertBox, 'error alert must be visible when task-board.js fails to load');
    assert.match(alertBox.textContent, /Could not load Tasks\./);
    const retryBtn = alertBox.find(n => n.classList?.contains('tb-retry-btn'));
    assert.ok(retryBtn, 'retry button must be rendered in load error state');
    assert.equal(retryBtn.textContent, 'Retry');

    // Verify zh localization via t()
    setLanguage('zh');
    host.render();
    const zhAlert = root.find(n => n.getAttribute?.('role') === 'alert');
    assert.match(zhAlert.textContent, /无法加载任务。/);
    const zhRetry = zhAlert.find(n => n.classList?.contains('tb-retry-btn'));
    assert.equal(zhRetry.textContent, '重试');

    // Clicking retry uses a cache-busting query specifier and recovers cleanly.
    shouldFail = false;
    zhRetry.click();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(specifiers.length, 2);
    assert.equal(specifiers[0], './task-board.js');
    assert.match(specifiers[1], /^\.\/task-board\.js\?retry=1-/);
    assert.equal(startedCount, 1);
    assert.match(root.textContent, /Board ready/);

    // If instance.start() throws later, the view still falls back to a visible error + Retry.
    const throwingHost = createTaskBoardHost({
      root,
      t,
      loadModule: async () => ({
        createTaskBoard: () => ({
          start() { throw new Error('Render crash'); },
          stop() {},
          reset() {},
          setRealtimeState() {}
        })
      })
    });
    setLanguage('en');
    throwingHost.start();
    await new Promise(r => setTimeout(r, 0));
    const crashAlert = root.find(n => n.getAttribute?.('role') === 'alert');
    assert.ok(crashAlert);
    assert.match(crashAlert.textContent, /Render crash/);
    assert.ok(crashAlert.find(n => n.classList?.contains('tb-retry-btn')));
  });
});

test('createTaskBoard shows visible translated error banner with retry on API errors and 404s', async () => {
  await withMockBrowser(async ({ MockElement }) => {
    setLanguage('en');
    const root = new MockElement('main');
    let mode = 'fail-goals';
    let calls = 0;

    const api = async path => {
      calls++;
      if (mode === 'fail-goals') {
        const err = new Error('Gateway timeout');
        err.status = 502;
        throw err;
      }
      if (mode === 'fail-tasks') {
        if (path === '/goals') return { items: [] };
        if (path.startsWith('/tasks')) {
          const err = new Error('Database busy');
          err.status = 503;
          throw err;
        }
        return { items: [], pm_id: null, paused: false, daily_task_cap: 20 };
      }
      if (mode === 'unsupported') {
        const err = new Error('Not found');
        err.status = 404;
        throw err;
      }
      return { items: [], pm_id: null, paused: false, daily_task_cap: 20 };
    };

    const board = createTaskBoard({
      root,
      api,
      t,
      getMe: () => ({ id: 'hum_owner', kind: 'owner', name: 'Owner' }),
      getPrincipals: () => [],
      toast: () => {}
    });

    board.start();
    await new Promise(r => setTimeout(r, 0));

    // 1. Primary /goals failure shows visible alert + Retry button
    const errBanner = root.find(n => n.classList?.contains('tb-banner-error'));
    assert.ok(errBanner);
    assert.equal(errBanner.hidden, false);
    assert.match(errBanner.textContent, /Could not load Tasks\./);
    assert.match(errBanner.textContent, /Gateway timeout/);
    const retryBtn = errBanner.find(n => n.classList?.contains('tb-retry-btn'));
    assert.ok(retryBtn);
    assert.equal(retryBtn.textContent, 'Retry');

    // 2. Clicking Retry when /tasks fails surfaces secondary failure instead of swallowing it
    mode = 'fail-tasks';
    const prevCalls = calls;
    retryBtn.click();
    await new Promise(r => setTimeout(r, 0));
    assert.ok(calls > prevCalls);
    assert.equal(errBanner.hidden, false);
    assert.match(errBanner.textContent, /Database busy/);

    // 3. Clicking Retry when API recovers hides the error banner
    mode = 'ok';
    retryBtn.click();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(errBanner.hidden, true);

    // 4. 404 shows backend-update notice translated in EN and ZH with Retry
    mode = 'unsupported';
    await board.refresh({ manual: true });
    const warnBanner = root.find(n => n.classList?.contains('tb-banner-warn'));
    assert.ok(warnBanner);
    assert.equal(warnBanner.hidden, false);
    assert.match(warnBanner.textContent, /Backend update required/);
    setLanguage('zh');
    board.render();
    assert.match(warnBanner.textContent, /需要更新后端/);
    assert.equal(warnBanner.find(n => n.classList?.contains('tb-retry-btn')).textContent, '重试');
  });
});

function createFetchApi(mockFetch) {
  return async (path, { method = 'GET', data, key } = {}) => {
    const headers = {};
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    if (key) headers['Idempotency-Key'] = key;
    const res = await mockFetch(`/api/v1${path}`, {
      method,
      headers,
      body: data !== undefined ? JSON.stringify(data) : undefined
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const err = new Error(body?.error?.message || body?.message || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = body?.error?.code || body?.code;
      throw err;
    }
    return body;
  };
}

const flush = () => new Promise(r => setTimeout(r, 0));

test('v2 availability list/set, board unavailable banner, and zh translations work via mocked fetch', async () => {
  await withMockBrowser(async ({ MockElement }) => {
    setLanguage('en');
    const root = new MockElement('main');
    const requests = [];
    const availability = [
      { principal_id: 'agt_codex', name: 'Codex', state: 'limited', effective_state: 'limited', until: '2099-05-01T12:00:00.000Z', reason: '5h quota', set_by: 'hum_owner', updated_at: '2026-12-07T10:00:00.000Z' },
      { principal_id: 'agt_cursor', name: 'Cursor', state: 'offline', effective_state: 'offline', until: null, reason: 'Maintenance', set_by: 'hum_owner', updated_at: '2026-12-07T10:00:00.000Z' },
      { principal_id: 'agt_claude', name: 'Claude', state: 'available', effective_state: 'available', until: null, reason: null, set_by: null, updated_at: null }
    ];

    const mockFetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ url, method, body });
      if (url === '/api/v1/agent-availability' && method === 'GET') {
        return new Response(JSON.stringify({ items: availability }), { status: 200 });
      }
      const putMatch = /^\/api\/v1\/agent-availability\/([^/]+)$/.exec(url);
      if (putMatch && method === 'PUT') {
        const pid = decodeURIComponent(putMatch[1]);
        const row = availability.find(a => a.principal_id === pid);
        if (row) {
          row.state = body.state;
          row.effective_state = body.state;
          row.until = body.until ?? null;
          row.reason = body.reason ?? null;
        }
        return new Response(JSON.stringify({ item: row }), { status: 200 });
      }
      if (url === '/api/v1/task-settings') {
        return new Response(JSON.stringify({ pm_id: 'agt_claude', paused: false, daily_task_cap: 20, fallbacks: {}, handoff_minutes: 60, proxy_agents: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };

    const board = createTaskBoard({
      root,
      api: createFetchApi(mockFetch),
      t,
      getMe: () => ({ id: 'hum_owner', kind: 'owner', name: 'Owner' }),
      getPrincipals: () => [
        { id: 'hum_owner', kind: 'owner', name: 'Owner', active: true },
        { id: 'agt_codex', kind: 'agent', name: 'Codex', active: true },
        { id: 'agt_cursor', kind: 'agent', name: 'Cursor', active: true },
        { id: 'agt_claude', kind: 'agent', name: 'Claude', active: true }
      ],
      toast: () => {}
    });

    board.start();
    await flush();

    // Board banner lists unavailable agents (Codex + Cursor), excluding available Claude
    const banner = root.find(n => n.dataset?.v2Section === 'unavailable-banner');
    assert.ok(banner, 'unavailable agents banner must render on board');
    assert.match(banner.textContent, /사용 불가 에이전트 \(2\)/);
    assert.match(banner.textContent, /Codex/);
    assert.match(banner.textContent, /한도/);
    assert.match(banner.textContent, /5h quota/);
    assert.match(banner.textContent, /Cursor/);
    assert.match(banner.textContent, /오프라인/);
    assert.doesNotMatch(banner.textContent, /Claude/);

    // Switch to Settings tab and inspect Agent Availability section
    const settingsTab = root.find(n => n.dataset?.tab === 'settings');
    settingsTab.click();
    const availSection = root.find(n => n.dataset?.v2Section === 'availability');
    assert.ok(availSection && !availSection.hidden);
    assert.match(availSection.textContent, /에이전트 상태/);
    const rows = availSection.findAll(n => n.classList?.contains('tb-avail-item'));
    assert.equal(rows.length, 3);

    // Update Claude to limited with until & reason
    const claudeForm = availSection.find(n => n.tagName === 'FORM' && n.dataset?.principalId === 'agt_claude');
    assert.ok(claudeForm);
    const stateSel = claudeForm.find(n => n.dataset?.control === 'avail-state');
    const untilInput = claudeForm.find(n => n.dataset?.control === 'avail-until');
    const reasonInput = claudeForm.find(n => n.dataset?.control === 'avail-reason');
    stateSel.value = 'limited';
    stateSel.dispatchEvent({ type: 'change' });
    untilInput.value = '2099-06-01T08:30:00.000Z';
    reasonInput.value = 'Pro limit reached';
    claudeForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await flush();
    await flush();

    const putCall = requests.find(r => r.method === 'PUT' && r.url === '/api/v1/agent-availability/agt_claude');
    assert.ok(putCall, 'must PUT /api/v1/agent-availability/agt_claude');
    assert.deepEqual(putCall.body, {
      state: 'limited',
      until: '2099-06-01T08:30:00.000Z',
      reason: 'Pro limit reached'
    });

    // Reset Codex back to available -> clears until and reason to null
    const codexForm = availSection.find(n => n.tagName === 'FORM' && n.dataset?.principalId === 'agt_codex');
    const codexSel = codexForm.find(n => n.dataset?.control === 'avail-state');
    codexSel.value = 'available';
    codexSel.dispatchEvent({ type: 'change' });
    codexForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await flush();
    await flush();

    const resetCall = requests.find(r => r.method === 'PUT' && r.url === '/api/v1/agent-availability/agt_codex');
    assert.ok(resetCall);
    assert.deepEqual(resetCall.body, { state: 'available', until: null, reason: null });

    // Verify ZH translations render cleanly
    setLanguage('zh');
    board.render();
    assert.match(availSection.textContent, /Agent 状态/);
    assert.match(availSection.textContent, /可用/);
    assert.match(availSection.textContent, /已达限额/);
    assert.match(availSection.textContent, /已离线/);
    board.stop();
  });
});

test('fallback editor, handoff_minutes, and proxy_agents save exact PUT /task-settings payload', async () => {
  await withMockBrowser(async ({ MockElement }) => {
    setLanguage('en');
    const root = new MockElement('main');
    const putPayloads = [];
    let currentSettings = {
      pm_id: 'agt_pm',
      paused: false,
      daily_task_cap: 20,
      fallbacks: { agt_codex: ['agt_claude'] },
      handoff_minutes: 60,
      proxy_agents: ['agt_muse']
    };

    const mockFetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const body = init.body ? JSON.parse(init.body) : null;
      if (url === '/api/v1/agent-availability') {
        return new Response(JSON.stringify({
          items: [
            { principal_id: 'agt_pm', name: 'PM', state: 'available', effective_state: 'available' },
            { principal_id: 'agt_codex', name: 'Codex', state: 'available', effective_state: 'available' },
            { principal_id: 'agt_claude', name: 'Claude', state: 'available', effective_state: 'available' },
            { principal_id: 'agt_cursor', name: 'Cursor', state: 'available', effective_state: 'available' },
            { principal_id: 'agt_muse', name: 'Muse', state: 'available', effective_state: 'available' },
            { principal_id: 'agt_grok', name: 'Grok', state: 'available', effective_state: 'available' }
          ]
        }), { status: 200 });
      }
      if (url === '/api/v1/task-settings' && method === 'GET') {
        return new Response(JSON.stringify(currentSettings), { status: 200 });
      }
      if (url === '/api/v1/task-settings' && method === 'PUT') {
        putPayloads.push(body);
        currentSettings = { ...currentSettings, ...body };
        return new Response(JSON.stringify(currentSettings), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };

    const principals = [
      { id: 'hum_owner', kind: 'owner', name: 'Owner', active: true },
      { id: 'agt_pm', kind: 'agent', name: 'PM', active: true },
      { id: 'agt_codex', kind: 'agent', name: 'Codex', active: true },
      { id: 'agt_claude', kind: 'agent', name: 'Claude', active: true },
      { id: 'agt_cursor', kind: 'agent', name: 'Cursor', active: true },
      { id: 'agt_muse', kind: 'agent', name: 'Muse', active: true },
      { id: 'agt_grok', kind: 'agent', name: 'Grok', active: true }
    ];

    const board = createTaskBoard({
      root,
      api: createFetchApi(mockFetch),
      t,
      getMe: () => ({ id: 'hum_owner', kind: 'owner', name: 'Owner' }),
      getPrincipals: () => principals,
      toast: () => {}
    });

    board.start();
    await flush();

    root.find(n => n.dataset?.tab === 'settings').click();

    // Edit fallbacks for agt_codex: add agt_cursor, then move it up ahead of agt_claude
    const codexRow = root.find(n => n.classList?.contains('tb-fallback-row') && n.dataset?.agentId === 'agt_codex');
    assert.ok(codexRow);
    const addSelect = codexRow.find(n => n.dataset?.control === 'fallback-add-select');
    assert.equal(addSelect.children.some(opt => opt.value === 'agt_codex'), false, 'cannot self-reference');
    addSelect.value = 'agt_cursor';
    codexRow.find(n => n.dataset?.action === 'fallback-add').click();

    const cursorChip = root.find(n => n.classList?.contains('tb-fallback-row') && n.dataset?.agentId === 'agt_codex')
      .find(n => n.classList?.contains('tb-fallback-chip') && n.dataset?.fallbackId === 'agt_cursor');
    assert.ok(cursorChip);
    cursorChip.find(n => n.dataset?.action === 'fallback-up').click();

    // Update handoff_minutes to 45
    const handoffInput = root.find(n => n.id === 'tb-setting-handoff');
    assert.ok(handoffInput);
    handoffInput.value = '45';
    handoffInput.dispatchEvent({ type: 'change' });

    // Enable agt_grok in proxy agents multi-select
    const grokCheckbox = root.find(n => n.dataset?.control === 'proxy-agent' && n.value === 'agt_grok');
    assert.ok(grokCheckbox);
    grokCheckbox.checked = true;
    grokCheckbox.dispatchEvent({ type: 'change' });

    // Submit settings form
    const settingsForm = root.find(n => n.classList?.contains('tb-settings-form'));
    settingsForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await flush();

    assert.equal(putPayloads.length, 1);
    assert.deepEqual(putPayloads[0], {
      pm_id: 'agt_pm',
      paused: false,
      daily_task_cap: 20,
      fallbacks: { agt_codex: ['agt_cursor', 'agt_claude'] },
      handoff_minutes: 45,
      proxy_agents: ['agt_muse', 'agt_grok']
    });
    board.stop();
  });
});

test('task detail reassign and reviewer controls send contract-v2 payloads and guard reviewer conflict', async () => {
  await withMockBrowser(async ({ MockElement }) => {
    setLanguage('en');
    const root = new MockElement('main');
    const postCalls = [];
    let task = {
      id: 'tsk_1',
      goal_id: 'goal_1',
      title: 'Implement v2 UI',
      description: 'Build settings and board v2',
      assignee_id: 'agt_codex',
      reviewer_id: 'agt_claude',
      status: 'in_progress',
      attempt: 1,
      version: 3,
      depends_on: [],
      result_urls: [],
      created_at: '2026-12-07T09:00:00.000Z',
      updated_at: '2026-12-07T09:10:00.000Z'
    };

    const mockFetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const body = init.body ? JSON.parse(init.body) : null;
      if (method === 'POST') postCalls.push({ url, body });
      if (url === '/api/v1/agent-availability') {
        return new Response(JSON.stringify({
          items: [
            { principal_id: 'agt_codex', name: 'Codex', state: 'limited', effective_state: 'limited' },
            { principal_id: 'agt_claude', name: 'Claude', state: 'available', effective_state: 'available' },
            { principal_id: 'agt_cursor', name: 'Cursor', state: 'available', effective_state: 'available' }
          ]
        }), { status: 200 });
      }
      if (url.startsWith('/api/v1/tasks?')) {
        return new Response(JSON.stringify({ items: [task] }), { status: 200 });
      }
      if (url === '/api/v1/tasks/tsk_1' && method === 'GET') {
        return new Response(JSON.stringify({ task, events: [], approvals: [] }), { status: 200 });
      }
      if (url === '/api/v1/tasks/tsk_1/reassign' && method === 'POST') {
        task = {
          ...task,
          assignee_id: body.assignee_id,
          reviewer_id: body.reviewer_id !== undefined ? body.reviewer_id : task.reviewer_id,
          status: 'assigned',
          version: task.version + 1
        };
        return new Response(JSON.stringify({ task }), { status: 200 });
      }
      if (url === '/api/v1/tasks/tsk_1/reviewer' && method === 'POST') {
        task = { ...task, reviewer_id: body.reviewer_id, version: task.version + 1 };
        return new Response(JSON.stringify({ task }), { status: 200 });
      }
      if (url === '/api/v1/task-settings') {
        return new Response(JSON.stringify({ pm_id: 'agt_claude', paused: false, daily_task_cap: 20 }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };

    const board = createTaskBoard({
      root,
      api: createFetchApi(mockFetch),
      t,
      getMe: () => ({ id: 'hum_owner', kind: 'owner', name: 'Owner' }),
      getPrincipals: () => [
        { id: 'hum_owner', kind: 'owner', name: 'Owner', active: true },
        { id: 'agt_codex', kind: 'agent', name: 'Codex', active: true },
        { id: 'agt_claude', kind: 'agent', name: 'Claude', active: true },
        { id: 'agt_cursor', kind: 'agent', name: 'Cursor', active: true }
      ],
      toast: () => {}
    });

    board.start();
    await flush();

    board.openTask('tsk_1');
    await flush();

    const drawer = root.find(n => n.classList?.contains('tb-detail-drawer'));
    assert.ok(drawer && !drawer.hidden);

    // 1. Reassigning to current reviewer (agt_claude) while keeping reviewer blocks client-side
    const reassignSec = drawer.find(n => n.dataset?.section === 'reassign-control');
    assert.ok(reassignSec, 'v2 allows reassigning in_progress tasks');
    const assigneeSel = reassignSec.find(n => n.dataset?.control === 'reassign-assignee');
    assigneeSel.value = 'agt_claude';
    reassignSec.find(n => n.dataset?.action === 'reassign').click();
    await flush();
    assert.equal(postCalls.length, 0, 'reviewer conflict must be blocked client-side');
    assert.match(reassignSec.textContent, /검토자는 담당자와 달라야 합니다/);

    // 2. Valid reassign with new assignee, new reviewer, and handoff note
    assigneeSel.value = 'agt_cursor';
    reassignSec.find(n => n.dataset?.control === 'reassign-reviewer').value = 'agt_codex';
    reassignSec.find(n => n.dataset?.control === 'reassign-note').value = 'quota handoff';
    reassignSec.find(n => n.dataset?.action === 'reassign').click();
    await flush();
    await flush();

    assert.equal(postCalls.length, 1);
    assert.equal(postCalls[0].url, '/api/v1/tasks/tsk_1/reassign');
    assert.deepEqual(postCalls[0].body, {
      assignee_id: 'agt_cursor',
      reviewer_id: 'agt_codex',
      note: 'quota handoff',
      expected_version: 3
    });

    // 3. Change reviewer control sends POST /tasks/:id/reviewer with reviewer_id + note
    const reviewerSec = drawer.find(n => n.dataset?.section === 'reviewer-control');
    assert.ok(reviewerSec, 'v2 renders change reviewer control');
    const revSelect = reviewerSec.find(n => n.dataset?.control === 'reviewer-select');
    assert.equal(revSelect.children.some(opt => opt.value === 'agt_cursor'), false, 'assignee excluded from reviewer options');
    revSelect.value = 'agt_claude';
    reviewerSec.find(n => n.dataset?.control === 'reviewer-note').value = 'review swap';
    reviewerSec.find(n => n.dataset?.action === 'change-reviewer').click();
    await flush();
    await flush();

    assert.equal(postCalls.length, 2);
    assert.equal(postCalls[1].url, '/api/v1/tasks/tsk_1/reviewer');
    assert.deepEqual(postCalls[1].body, {
      reviewer_id: 'agt_claude',
      note: 'review swap',
      expected_version: 4
    });

    // 4. Clearing reviewer sends reviewer_id: null
    const reviewerSec2 = drawer.find(n => n.dataset?.section === 'reviewer-control');
    reviewerSec2.find(n => n.dataset?.control === 'reviewer-select').value = '';
    reviewerSec2.find(n => n.dataset?.action === 'change-reviewer').click();
    await flush();
    await flush();

    assert.equal(postCalls.length, 3);
    assert.equal(postCalls[2].url, '/api/v1/tasks/tsk_1/reviewer');
    assert.deepEqual(postCalls[2].body, {
      reviewer_id: null,
      expected_version: 5
    });
    board.stop();
  });
});

test('task cards and detail render 인계됨, 대리 제출 (by X), and 멈춤 badges from task events in KO and ZH', async () => {
  await withMockBrowser(async ({ MockElement }) => {
    setLanguage('en');
    const root = new MockElement('main');
    const tasks = [
      {
        id: 'tsk_handoff', title: 'Auto handed off task', assignee_id: 'agt_claude', status: 'assigned', version: 2,
        events: [
          { seq: 1, task_id: 'tsk_handoff', kind: 'created', actor_id: 'agt_pm', data: {} },
          { seq: 2, task_id: 'tsk_handoff', kind: 'reassigned', actor_id: 'hum_owner', data: { auto: true, from: 'agt_codex', reason: 'unavailable' } }
        ]
      },
      {
        id: 'tsk_proxy', title: 'Hosted bot proxy task', assignee_id: 'agt_muse', reviewer_id: 'agt_claude', status: 'in_review', version: 3
      },
      {
        id: 'tsk_stalled', title: 'Stalled task', assignee_id: 'agt_codex', status: 'in_progress', version: 2
      },
      {
        id: 'tsk_manual', title: 'Manual override task', assignee_id: 'agt_cursor', status: 'assigned', version: 3,
        events: [
          { seq: 10, task_id: 'tsk_manual', kind: 'reassigned', actor_id: 'hum_owner', data: { auto: true, from: 'agt_codex' } },
          { seq: 11, task_id: 'tsk_manual', kind: 'reassigned', actor_id: 'hum_owner', data: {} }
        ]
      }
    ];
    const unreadEvents = [
      { seq: 20, task_id: 'tsk_proxy', kind: 'submitted', actor_id: 'agt_pm', data: { proxy_by: 'agt_pm', author: 'agt_muse' } },
      { seq: 21, task_id: 'tsk_stalled', kind: 'stalled', actor_id: 'hum_owner', data: { reason: 'no_fallback' } }
    ];

    const mockFetch = async url => {
      if (url === '/api/v1/agent-availability') return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (url.startsWith('/api/v1/tasks?')) return new Response(JSON.stringify({ items: tasks }), { status: 200 });
      if (url === '/api/v1/task-events/unread') return new Response(JSON.stringify({ items: unreadEvents }), { status: 200 });
      if (url === '/api/v1/tasks/tsk_proxy') {
        return new Response(JSON.stringify({ task: tasks[1], events: [unreadEvents[0]], approvals: [] }), { status: 200 });
      }
      if (url === '/api/v1/task-settings') {
        return new Response(JSON.stringify({ pm_id: 'agt_pm', paused: false, daily_task_cap: 20 }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };

    const board = createTaskBoard({
      root,
      api: createFetchApi(mockFetch),
      t,
      getMe: () => ({ id: 'hum_owner', kind: 'owner', name: 'Owner' }),
      getPrincipals: () => [
        { id: 'hum_owner', kind: 'owner', name: 'Owner', active: true },
        { id: 'agt_pm', kind: 'agent', name: 'PM', active: true },
        { id: 'agt_codex', kind: 'agent', name: 'Codex', active: true },
        { id: 'agt_claude', kind: 'agent', name: 'Claude', active: true },
        { id: 'agt_cursor', kind: 'agent', name: 'Cursor', active: true },
        { id: 'agt_muse', kind: 'agent', name: 'Muse', active: true }
      ],
      toast: () => {}
    });

    board.start();
    await flush();

    const handoffCard = root.find(n => n.dataset?.taskId === 'tsk_handoff');
    const proxyCard = root.find(n => n.dataset?.taskId === 'tsk_proxy');
    const stalledCard = root.find(n => n.dataset?.taskId === 'tsk_stalled');
    const manualCard = root.find(n => n.dataset?.taskId === 'tsk_manual');

    assert.equal(handoffCard.find(n => n.dataset?.badge === 'handoff')?.textContent, '인계됨');
    assert.equal(proxyCard.find(n => n.dataset?.badge === 'proxy')?.textContent, '대리 제출 (by PM)');
    assert.equal(stalledCard.find(n => n.dataset?.badge === 'stalled')?.textContent, '멈춤');
    assert.equal(manualCard.find(n => n.dataset?.badge === 'handoff'), null, 'manual reassign must clear auto handoff badge');

    // Open proxy task detail and verify ZH translations of badges
    board.openTask('tsk_proxy');
    await flush();
    setLanguage('zh');
    board.render();

    assert.equal(root.find(n => n.dataset?.taskId === 'tsk_handoff').find(n => n.dataset?.badge === 'handoff')?.textContent, '已交接');
    assert.equal(root.find(n => n.dataset?.taskId === 'tsk_proxy').find(n => n.dataset?.badge === 'proxy')?.textContent, '代理提交（由 PM）');
    assert.equal(root.find(n => n.dataset?.taskId === 'tsk_stalled').find(n => n.dataset?.badge === 'stalled')?.textContent, '已停滞');
    board.stop();
  });
});

test('404 feature-detect on GET /agent-availability hides v2 sections cleanly without erroring', async () => {
  await withMockBrowser(async ({ MockElement }) => {
    setLanguage('en');
    const root = new MockElement('main');
    const settingsPuts = [];
    const tasks = [
      { id: 'tsk_prog', title: 'In progress task', assignee_id: 'agt_codex', status: 'in_progress', version: 1, depends_on: [], result_urls: [] },
      { id: 'tsk_asgn', title: 'Assigned task', assignee_id: 'agt_codex', status: 'assigned', version: 1, depends_on: [], result_urls: [] }
    ];

    const mockFetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const body = init.body ? JSON.parse(init.body) : null;
      if (url === '/api/v1/agent-availability') {
        return new Response(JSON.stringify({ error: { code: 'not_found', message: 'Not found' } }), { status: 404 });
      }
      if (url.startsWith('/api/v1/tasks?')) return new Response(JSON.stringify({ items: tasks }), { status: 200 });
      if (url === '/api/v1/tasks/tsk_prog') return new Response(JSON.stringify({ task: tasks[0], events: [], approvals: [] }), { status: 200 });
      if (url === '/api/v1/tasks/tsk_asgn') return new Response(JSON.stringify({ task: tasks[1], events: [], approvals: [] }), { status: 200 });
      if (url === '/api/v1/task-settings' && method === 'GET') {
        return new Response(JSON.stringify({ pm_id: 'agt_codex', paused: false, daily_task_cap: 20 }), { status: 200 });
      }
      if (url === '/api/v1/task-settings' && method === 'PUT') {
        settingsPuts.push(body);
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };

    const board = createTaskBoard({
      root,
      api: createFetchApi(mockFetch),
      t,
      getMe: () => ({ id: 'hum_owner', kind: 'owner', name: 'Owner' }),
      getPrincipals: () => [
        { id: 'hum_owner', kind: 'owner', name: 'Owner', active: true },
        { id: 'agt_codex', kind: 'agent', name: 'Codex', active: true },
        { id: 'agt_claude', kind: 'agent', name: 'Claude', active: true }
      ],
      toast: () => {}
    });

    board.start();
    await flush();

    // Neither error banner nor backend-unsupported banner is shown
    assert.equal(root.find(n => n.classList?.contains('tb-banner-error')).hidden, true);
    assert.equal(root.find(n => n.classList?.contains('tb-banner-warn')).hidden, true);
    assert.equal(root.find(n => n.dataset?.v2Section === 'unavailable-banner'), null);

    // Settings tab hides all v2 sections and saves v1-only payload
    root.find(n => n.dataset?.tab === 'settings').click();
    assert.equal(root.find(n => n.dataset?.v2Section === 'availability').hidden, true);
    assert.equal(root.find(n => n.dataset?.v2Section === 'task-settings-v2').hidden, true);

    root.find(n => n.classList?.contains('tb-settings-form')).dispatchEvent({ type: 'submit', preventDefault() {} });
    await flush();
    assert.equal(settingsPuts.length, 1);
    assert.deepEqual(settingsPuts[0], { pm_id: 'agt_codex', paused: false, daily_task_cap: 20 });

    // Task detail on v1 hides reviewer control and blocks in_progress reassign
    board.openTask('tsk_prog');
    await flush();
    const drawer = root.find(n => n.classList?.contains('tb-detail-drawer'));
    assert.equal(drawer.find(n => n.dataset?.section === 'reviewer-control'), null);
    assert.equal(drawer.find(n => n.dataset?.section === 'reassign-control'), null);

    // Assigned task still has v1 reassign without v2 reviewer/note controls
    board.openTask('tsk_asgn');
    await flush();
    const asgnReassign = drawer.find(n => n.dataset?.section === 'reassign-control');
    assert.ok(asgnReassign);
    assert.equal(asgnReassign.find(n => n.dataset?.control === 'reassign-reviewer'), null);
    assert.equal(asgnReassign.find(n => n.dataset?.control === 'reassign-note'), null);
    board.stop();
  });
});
