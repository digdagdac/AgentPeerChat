import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { build } from 'esbuild';
import { createAppExperience } from '../public/pwa.js';
import { setLanguage } from '../public/i18n.js';

function createSwHarness({ networkFetch, initialCaches = {} }) {
  const listeners = new Map();
  const stores = new Map();
  for (const [name, entries] of Object.entries(initialCaches)) {
    stores.set(name, new Map(Object.entries(entries)));
  }
  let skipWaitingCalled = false;
  let claimed = false;

  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const map = stores.get(name);
      return {
        async addAll(items) {
          for (const item of items) {
            const req = item instanceof Request ? item : new Request(new URL(item, 'https://app.test').href);
            const res = await networkFetch(req);
            if (!res.ok) throw new Error(`Precache failed: ${req.url}`);
            map.set(new URL(req.url).pathname, res.clone());
          }
        },
        async match(key) {
          const path = typeof key === 'string'
            ? new URL(key, 'https://app.test').pathname
            : new URL(key.url).pathname;
          return map.get(path) ?? undefined;
        },
        async put(key, response) {
          const path = typeof key === 'string'
            ? new URL(key, 'https://app.test').pathname
            : new URL(key.url).pathname;
          map.set(path, response);
        }
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); }
  };

  class SwRequest extends Request {
    constructor(input, init) {
      super(typeof input === 'string' ? new URL(input, 'https://app.test').href : input, init);
    }
  }

  const sandbox = {
    URL,
    URLSearchParams,
    Request: SwRequest,
    Response,
    Headers,
    AbortSignal,
    caches,
    fetch: (input, init) => networkFetch(input, init),
    importScripts: () => {},
    self: null
  };
  sandbox.self = {
    location: new URL('https://app.test/sw.js'),
    addEventListener(type, fn) { listeners.set(type, fn); },
    async skipWaiting() { skipWaitingCalled = true; },
    clients: {
      async claim() { claimed = true; },
      async matchAll() { return []; }
    },
    registration: { async showNotification() {} }
  };

  return {
    sandbox,
    listeners,
    stores,
    state: () => ({ skipWaitingCalled, claimed })
  };
}

test('pwa-assets.js hash matches current public shell assets and includes task board files', async () => {
  const entries = (await readdir('public'))
    .filter(f => /\.(js|css|png|svg|webmanifest)$/.test(f) && !['sw.js', 'pwa-assets.js'].includes(f));
  const assets = ['/index.html', '/offline.html', ...entries.map(f => '/' + f)];
  for (const file of await readdir('public/avatars')) {
    if (file.endsWith('.svg')) assets.push('/avatars/' + file);
  }
  const hash = createHash('sha256');
  for (const file of [...assets, '/sw.js'].sort()) {
    hash.update(file + '\0');
    hash.update(await readFile('public' + file));
  }
  const expectedCache = 'agentpeerchat-shell-' + hash.digest('hex').slice(0, 16);
  const pwaAssetsSource = await readFile('public/pwa-assets.js', 'utf8');
  assert.ok(pwaAssetsSource.includes(JSON.stringify(expectedCache)), `pwa-assets.js cache version should be ${expectedCache}`);
  for (const required of ['/app.js', '/task-board.js', '/task-board.css', '/task-board-loader.js', '/pwa.js']) {
    assert.ok(pwaAssetsSource.includes(JSON.stringify(required)), `PWA_ASSETS missing ${required}`);
  }
});

test('service worker serves the app in a browser without AbortSignal.timeout', async () => {
  const swSource = await readFile('public/sw.js', 'utf8');
  const { sandbox, listeners } = createSwHarness({ networkFetch: async () => new Response('app'), initialCaches: { shell: { '/offline.html': new Response('offline') } } });
  sandbox.AbortSignal = {}; sandbox.PWA_CACHE = 'shell'; sandbox.PWA_ASSETS = [];
  vm.runInNewContext(swSource, sandbox);
  let answer; listeners.get('fetch')({ request: { url: 'https://app.test/', method: 'GET', mode: 'navigate' }, respondWith(value) { answer = value; } });
  assert.equal(await (await answer).text(), 'app');
});

test('service worker precaches with reload, serves fresh assets network-first after deploy, and falls back offline', async () => {
  const [swSource, pwaAssetsSource] = await Promise.all([
    readFile('public/sw.js', 'utf8'),
    readFile('public/pwa-assets.js', 'utf8')
  ]);

  let version = 'v1';
  let offline = false;
  const seenRequests = [];

  const harness = createSwHarness({
    initialCaches: {
      'agentpeerchat-shell-old0000000000000': {
        '/app.js': new Response('stale-old-app', { status: 200 })
      }
    },
    networkFetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const cacheMode = init?.cache ?? req.cache;
      const pathname = new URL(req.url).pathname;
      seenRequests.push({ pathname, cacheMode });
      if (offline) throw new TypeError('Network offline');
      return new Response(`${version}:${pathname}`, { status: 200 });
    }
  });

  vm.runInNewContext(pwaAssetsSource + '\n' + swSource, harness.sandbox);

  // Install precaches with cache: 'reload' so HTTP cache cannot poison PWA_CACHE.
  let installPromise;
  harness.listeners.get('install')({ waitUntil(p) { installPromise = p; } });
  await installPromise;
  assert.equal(harness.state().skipWaitingCalled, true);
  assert.ok(seenRequests.some(r => r.pathname === '/app.js' && r.cacheMode === 'reload'));
  assert.ok(seenRequests.some(r => r.pathname === '/task-board.js' && r.cacheMode === 'reload'));

  // Activate removes older shell caches and claims open clients.
  let activatePromise;
  harness.listeners.get('activate')({ waitUntil(p) { activatePromise = p; } });
  await activatePromise;
  assert.equal(harness.state().claimed, true);
  assert.equal(harness.stores.has('agentpeerchat-shell-old0000000000000'), false);

  // After a new deploy (v2), even the previously active SW fetches v2 /app.js network-first
  // instead of serving stale v1 /app.js alongside v2 /index.html.
  version = 'v2';
  let responsePromise;
  harness.listeners.get('fetch')({
    request: new Request('https://app.test/app.js', { method: 'GET' }),
    respondWith(p) { responsePromise = p; }
  });
  const freshApp = await responsePromise;
  assert.equal(await freshApp.text(), 'v2:/app.js');

  // Query-string cache-busting retry requests bypass the SW entirely.
  let intercepted = false;
  harness.listeners.get('fetch')({
    request: new Request('https://app.test/task-board.js?retry=1', { method: 'GET' }),
    respondWith() { intercepted = true; }
  });
  assert.equal(intercepted, false);

  // Offline fallback serves the updated cached v2 /app.js.
  offline = true;
  let offlinePromise;
  harness.listeners.get('fetch')({
    request: new Request('https://app.test/app.js', { method: 'GET' }),
    respondWith(p) { offlinePromise = p; }
  });
  const cachedApp = await offlinePromise;
  assert.equal(await cachedApp.text(), 'v2:/app.js');
});

test('createAppExperience reloads only when replacing an existing SW controller and checks updates on reconnect', async () => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    matchMedia: globalThis.matchMedia,
    isSecureContext: globalThis.isSecureContext,
    innerHeight: globalThis.innerHeight
  };

  const winListeners = new Map();
  const docListeners = new Map();
  const swListeners = new Map();
  let updateCalls = 0;
  let reloadCalls = 0;
  const registration = { async update() { updateCalls++; } };

  const sw = {
    controller: null,
    addEventListener(type, fn) {
      if (!swListeners.has(type)) swListeners.set(type, []);
      swListeners.get(type).push(fn);
    },
    register: async () => registration
  };
  const emit = (map, type, event = {}) => { for (const fn of map.get(type) ?? []) fn(event); };

  setLanguage('en');
  globalThis.window = {
    visualViewport: null,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    }
  };
  globalThis.document = {
    hidden: false,
    documentElement: { style: { setProperty() {} } },
    body: { classList: { toggle() {} } },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: true, userAgent: 'Chrome', serviceWorker: sw },
    configurable: true
  });
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.isSecureContext = true;
  globalThis.innerHeight = 800;

  try {
    const mkBtn = () => ({ hidden: false, title: '', ariaLabel: '', textContent: '', addEventListener() {} });
    const experience = createAppExperience({
      installButton: mkBtn(),
      settingsButton: mkBtn(),
      banner: { hidden: true, textContent: '' },
      showHelp: () => {},
      onPush: () => {},
      onResume: () => {},
      onUpdate: () => { reloadCalls++; }
    });
    await experience.ready();

    // First install claims controller (null -> v1): must NOT reload.
    sw.controller = { scriptURL: 'https://app.test/sw.js' };
    emit(swListeners, 'controllerchange');
    assert.equal(reloadCalls, 0);

    // Returning online forces an SW update check.
    emit(winListeners, 'online');
    await new Promise(r => setTimeout(r, 0));
    assert.equal(updateCalls, 1);

    // Subsequent SW activation (v1 -> v2) triggers reload exactly once.
    emit(swListeners, 'controllerchange');
    emit(swListeners, 'controllerchange');
    assert.equal(reloadCalls, 1);
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    if (prev.navigatorDesc) Object.defineProperty(globalThis, 'navigator', prev.navigatorDesc);
    globalThis.matchMedia = prev.matchMedia;
    globalThis.isSecureContext = prev.isSecureContext;
    globalThis.innerHeight = prev.innerHeight;
  }
});

test('service worker distinguishes conversation pushes without forwarding routing data to tabs', async () => {
  const { sandbox, listeners } = createSwHarness({});
  const messages = [];
  sandbox.self.clients.matchAll = async () => [{ postMessage: message => messages.push({ ...message }) }];
  vm.runInNewContext(await readFile('public/sw.js', 'utf8'), sandbox);
  const push = data => new Promise(resolve => listeners.get('push')({ data: { json: () => data }, waitUntil: resolve }));
  await push({ thread_id: 'thr_fixture', language: 'en' });
  await push({ thread_id: 'thr_fixture', title: 'Task completed', url: '/#task=tsk_fixture' });
  await push({});
  assert.deepEqual(messages, [
    { type: 'mailbox_changed', conversation: true },
    { type: 'mailbox_changed', conversation: false },
    { type: 'mailbox_changed', conversation: false }
  ]);
});

test('worker sends Cache-Control: no-cache on /sw.js, /pwa-assets.js, and /index.html', async () => {
  const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;
  const env = {
    DB: null,
    ASSETS: { fetch: async req => new Response('ok:' + new URL(req.url).pathname, { status: 200 }) }
  };

  for (const path of ['/sw.js', '/pwa-assets.js', '/', '/index.html']) {
    const res = await worker.fetch(new Request('https://app.test' + path), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-cache', `${path} must send Cache-Control: no-cache`);
    if (path === '/sw.js') assert.equal(res.headers.get('Service-Worker-Allowed'), '/');
  }
});
