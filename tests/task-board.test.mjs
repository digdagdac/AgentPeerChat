import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  TASK_STATUSES,
  normalizeList,
  normalizeSettings,
  parseJsonArray,
  safeExternalUrl,
  computeGoalProgress,
  groupTasksByStatus,
  taskActionsFor,
  statusMeta,
  goalStatusMeta,
  approvalCategoryMeta,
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

  assert.deepEqual(normalizeSettings({ pm_id: 'agt_pm', paused: 1, daily_task_cap: 15, updated_at: '2026-01-01T00:00:00Z' }), {
    pm_id: 'agt_pm', paused: true, daily_task_cap: 15, updated_at: '2026-01-01T00:00:00Z'
  });
  assert.deepEqual(normalizeSettings({ settings: { pm_id: '', paused: 0, daily_task_cap: 0 } }), {
    pm_id: null, paused: false, daily_task_cap: 0, updated_at: null
  });
  assert.equal(normalizeSettings({ daily_task_cap: 1200 }).daily_task_cap, 1200);
  assert.equal(normalizeSettings({ daily_task_cap: -1 }).daily_task_cap, 20);
  assert.equal(normalizeSettings({ daily_task_cap: 1.5 }).daily_task_cap, 20);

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
    canPause: true, canResume: false, canCancel: true, canReassign: true
  });
  assert.deepEqual(taskActionsFor({ status: 'in_progress' }, owner, goal), {
    canPause: true, canResume: false, canCancel: true, canReassign: false
  });
  assert.deepEqual(taskActionsFor({ status: 'paused' }, owner, goal), {
    canPause: false, canResume: true, canCancel: true, canReassign: false
  });
  assert.deepEqual(taskActionsFor({ status: 'failed' }, owner, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: true
  });
  assert.deepEqual(taskActionsFor({ status: 'done' }, owner, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: false
  });
  assert.deepEqual(taskActionsFor({ status: 'failed' }, pm, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: true
  });
  assert.deepEqual(taskActionsFor({ status: 'assigned' }, worker, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: false
  });
});

test('status, goal, approval category, and event kind labels cover contract values', () => {
  assert.equal(statusMeta('awaiting_approval').label, '승인 대기');
  assert.equal(goalStatusMeta('planning').label, '계획 중');
  assert.equal(approvalCategoryMeta('external_send').label, '외부 전송');
  assert.equal(eventKindLabel('goal_planned'), '계획 완료');
  assert.equal(eventKindLabel('changes_requested'), '수정 요청');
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
