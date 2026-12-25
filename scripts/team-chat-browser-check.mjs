// Compares the team chat on screen with the API in one browser engine, against an isolated local Worker.
//   node scripts/team-chat-browser-check.mjs <chromium|firefox|webkit> [outputDirectory]
// TEAM_CHAT_ASSETS serves another copy of public/ (for a before/after run), TEAM_CHAT_OLD_ASSETS the
// release that an already installed app starts from, TEAM_CHAT_EXECUTABLE a browser outside Playwright's cache.
// TEAM_CHAT_GROUPS runs some of flow,background,sizes,fresh,release,mixed,turned,turnedback,kept,press,mobile,unchanged,reopen,retry. The mobile group uses an
// Android profile in Chromium and an iPhone profile in WebKit. Firefox has no mobile emulation.
// The mixed group starts from an installed TEAM_CHAT_OLD_ASSETS app and leaves it with one file of the other release.
// The turned group does the same with one or two older files, turns the phone and opens the keyboard. The turnedback group has one new
// file in the older release: a NOTE line, not a result, where the older release alone fails the same look. The kept group looks at the
// reading position, the draft, the photo and a failed message in such a mix.
// The retry group loses the first request for a room's messages in several ways and touches nothing.
// The unchanged group compares desktop windows with TEAM_CHAT_OLD_ASSETS pixel by pixel.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as playwright from 'playwright';
import { quadrantPng } from './image-test-fixtures.mjs';

const engine = process.argv[2] ?? 'chromium', out = resolve(process.argv[3] ?? join(tmpdir(), 'agentpeerchat-team-chat', engine));
const current = resolve(process.env.TEAM_CHAT_ASSETS ?? 'public'), previous = process.env.TEAM_CHAT_OLD_ASSETS && resolve(process.env.TEAM_CHAT_OLD_ASSETS);
const work = await mkdtemp(join(tmpdir(), 'agentpeerchat-team-chat-')), secret = randomBytes(24).toString('hex');
await mkdir(out, { recursive: true });
const wrangler = resolve('node_modules/wrangler/bin/wrangler.js'), env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };
const freePort = async () => { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const { port } = s.address(); await new Promise(r => s.close(r)); return port; };
const run = args => new Promise((done, fail) => { const child = spawn(process.execPath, [wrangler, ...args], { env, stdio: 'ignore' }); child.on('exit', code => code ? fail(Error(`wrangler ${args[0]} exited ${code}`)) : done()); });
await run(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', join(work, 'd1')]);
const upstream = await freePort(), inspector = await freePort();
const worker = spawn(process.execPath, [wrangler, 'dev', '--ip', '127.0.0.1', '--port', String(upstream), '--inspector-port', String(inspector), '--persist-to', join(work, 'd1'), '--var', `SETUP_SECRET:${secret}`, '--var', 'AGENTPEERCHAT_IMAGE_ACCESS:members', '--var', 'AGENTPEERCHAT_IMAGE_UPLOADS:1', '--show-interactive-dev-session=false'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let workerLog = ''; for (const stream of [worker.stdout, worker.stderr]) stream.on('data', data => { workerLog += data; });

// One origin in front of the Worker: it can swap releases, cut the network and record failed requests.
// Each group of checks gets its own origin, so the groups can run side by side.
const types = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', html: 'text/html; charset=utf-8', png: 'image/png', webmanifest: 'application/manifest+json' };
const policy = /'Content-Security-Policy', "([^"]+)"/.exec(await readFile('src/index.ts', 'utf8'))[1]; // the same limits as the real hub
const gateways = [];
async function origin() {
const proxy = { assets: current, down: false, sockets: new Set(), prefix: {}, from: {}, lose: {}, slow: {} };
const gateway = http.createServer(async (request, response) => {
  if (proxy.down) { request.socket.destroy(); return; }
  const path = new URL(request.url, 'http://local').pathname;
  // slow: milliseconds before the answer, by file name or by the last part of an API path.
  const wait = proxy.slow[path.split('/').at(-1)]; if (wait) await Promise.all([sleep(wait), proxy.hold]);
  // rule: 'drop', 'stall' or { status, after } for one API path, or a promise of that. after: the Retry-After header.
  const ruled = await proxy.rule?.(path); if (ruled === 'stall') return; if (ruled === 'drop') { request.socket.destroy(); return; }
  if (ruled) { response.writeHead(ruled.status, { 'Content-Type': 'application/json', ...(ruled.after ? { 'Retry-After': String(ruled.after) } : {}) }); response.end('{"error":{"message":"synthetic"}}'); return; }
  if (!path.startsWith('/api/')) {
    const name = path === '/' ? 'index.html' : path.slice(1), type = types[name.split('.').at(-1)];
    // lose: '503', 'drop' (connection cut) or 'stall' (no answer at all). from: another release for one file.
    const lost = proxy.lose[name]; if (lost) { proxy.lost = (proxy.lost ?? 0) + 1; if (lost === 'drop') request.socket.destroy(); else if (lost === '503') { response.writeHead(503); response.end(); } return; }
    if (type && !name.includes('..')) try { const file = await readFile(join(proxy.from[name] ?? proxy.assets, name)), bytes = proxy.prefix[name] ? proxy.prefix[name] + file : file; response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=0, must-revalidate', 'Content-Security-Policy': policy }); response.end(bytes); return; } catch {}
    response.writeHead(404); response.end(); return;
  }
  const forward = http.request({ host: '127.0.0.1', port: upstream, path: request.url, method: request.method, headers: request.headers }, reply => { response.writeHead(reply.statusCode, reply.headers); reply.pipe(response); });
  forward.on('error', () => response.destroy()); request.pipe(forward);
});
gateway.on('upgrade', (request, socket, head) => {
  if (proxy.down) { socket.destroy(); return; }
  const peer = net.connect(upstream, '127.0.0.1', () => { peer.write(`${request.method} ${request.url} HTTP/1.1\r\n${request.rawHeaders.reduce((text, value, i) => text + value + (i % 2 ? '\r\n' : ': '), '')}\r\n`); peer.write(head); socket.pipe(peer).pipe(socket); });
  proxy.sockets.add(socket); socket.on('close', () => { proxy.sockets.delete(socket); peer.destroy(); }); socket.on('error', () => peer.destroy()); peer.on('error', () => socket.destroy());
});
await new Promise(done => gateway.listen(0, '127.0.0.1', done)); gateways.push(gateway);
proxy.base = `http://127.0.0.1:${gateway.address().port}`; return proxy;
}
const direct = `http://127.0.0.1:${upstream}`, main = await origin(), cut = await origin(), sleep = ms => new Promise(done => setTimeout(done, ms));
const results = [];
const record = (name, ok, detail = {}) => { results.push({ name, ok: !!ok, ...detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${engine} ${name} ${JSON.stringify(detail)}`); };

let browser;
try {
  for (let i = 0; ; i++) { try { if ((await fetch(direct + '/api/v1/status')).ok) break; } catch {} if (i > 150) throw Error('Worker did not start: ' + workerLog.slice(-1500)); await sleep(200); }
  const api = async (path, { method, body, key = ownerKey } = {}) => {
    const response = await fetch(direct + '/api/v1' + path, { method: method ?? (body ? 'POST' : 'GET'), headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Idempotency-Key': crypto.randomUUID(), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const value = await response.json(); if (!response.ok) throw Error(`${path} ${response.status} ${JSON.stringify(value)}`); return value;
  };
  let ownerKey; ownerKey = (await api('/setup', { key: null, body: { name: '합성 소유자', setup_secret: secret } })).access_key;
  const agents = []; for (const name of ['합성 도츠', '합성 피클', '합성 그록', '합성 부이']) { const made = await api('/agents', { body: { name } }); agents.push({ id: made.principal.id, key: made.token.token }); }
  const say = (thread_id, content, key) => api('/messages', { key, body: { thread_id, type: 'text', content } });
  const room = (await api('/threads', { body: { title: '합성 팀 대화', members: agents.map(a => a.id) } })).thread.id;
  const plain = (await api('/threads', { body: { title: '합성 일반 방', members: agents.slice(0, 2).map(a => a.id) } })).thread.id;
  const dm = (await api('/threads', { body: { kind: 'direct', members: [agents[0].id] } })).thread.id;
  for (let i = 1; i <= 120; i++) await say(room, `팀 대화 ${i}\n확인용 **합성** 본문입니다.`, i % 3 ? agents[i % 4].key : undefined);
  await say(plain, '일반 방 본문'); await say(dm, 'DM 본문');
  await api(`/threads/${room}/lead`, { method: 'PUT', body: { principal_id: agents[0].id, allowed_task_kinds: ['build'], assignment_limit: 50, reset_period: 'day' } });
  await api(`/threads/${room}/plan`, { body: { text: '병렬 합성 작업', tasks: Array.from({ length: 8 }, (_, i) => ({ title: `병렬 단계 ${i + 1}`, kind: 'build', assignee_id: agents[i % 4].id })) } });
  const messagesOf = async id => { const all = []; let after = '0', page; do { page = await api(`/threads/${id}?after=${after}&limit=100`); all.push(...page.items); after = page.next_cursor; } while (page.has_more); return all.map(m => m.id); };
  // Same 8 parallel stages, never written to again, for the groups that only read.
  const still = (await api('/threads', { body: { title: '합성 고정 방', members: agents.map(a => a.id) } })).thread.id;
  for (let i = 1; i <= 30; i++) await say(still, `고정 방 ${i}\n확인용 **합성** 본문입니다.`, i % 3 ? agents[i % 4].key : undefined);
  await api(`/threads/${still}/plan`, { body: { text: '병렬 합성 작업', tasks: Array.from({ length: 8 }, (_, i) => ({ title: `병렬 단계 ${i + 1}`, kind: 'build', assignee_id: agents[i % 4].id })) } });
  // Created last, so their new messages never move the rows that another phone is about to tap.
  const away = []; for (const lane of [0, 1]) { const id = (await api('/threads', { body: { title: `합성 전환 방 ${lane}`, members: agents.map(a => a.id) } })).thread.id; for (let i = 0; i < 12; i++) await say(id, `전환 방 ${i}\n본문`, agents[i % 4].key); away.push(id); }
  const me = (await api('/me')).principal.id;
  const titles = (await api('/threads?after=0&limit=100')).items.map(t => t.kind === 'direct' ? t.participants.filter(p => p.id !== me).map(p => p.name).join(', ') : t.title).sort();

  browser = await playwright[engine].launch({ executablePath: process.env.TEAM_CHAT_EXECUTABLE || undefined });
  const viewport = { width: 1280, height: 720 };
  async function open({ hash = '', init, size = viewport, device, context, at = main } = {}) {
    context ??= await browser.newContext({ viewport: size, ...device, locale: 'ko-KR' }); context.setDefaultTimeout(10000);
    await context.addInitScript(() => { try { localStorage.setItem('agentgram.language', 'ko'); } catch {} });
    if (init) await context.addInitScript(init);
    const page = await context.newPage(), errors = []; page.on('pageerror', error => errors.push(error.message)); page.errors = errors; page.loads = 0; page.on('domcontentloaded', () => { page.loads++; });
    await page.goto(at.base + '/' + hash); return page;
  }
  const signIn = options => open({ ...options, hash: '#access_key=' + ownerKey });
  const listed = page => page.waitForFunction(n => document.querySelectorAll('.thread-item').length >= n, titles.length, { timeout: 8000 }).then(() => true, () => false);
  // The app covers the page until the first room has loaded. What is behind that screen is not what a person sees, so it is not measured.
  const opened = (page, timeout = 20000) => page.waitForFunction(() => { const screen = document.querySelector('#boot-state'); return screen && !screen.getClientRects().length; }, null, { timeout }).then(() => true, () => false);
  const view = page => page.evaluate(() => {
    const shown = node => !!node && node.getClientRects().length > 0, list = document.querySelector('#message-list');
    if (!list) return { list: [], ids: [], bodyShown: false, height: 0, visibleBubbles: 0, latestShown: false, page: document.title };
    const box = list.getBoundingClientRect(), whole = row => { const first = row.querySelector('.message-meta'), from = (first.getClientRects().length ? first : row.querySelector('.bubble')).getBoundingClientRect(), to = row.querySelector('.bubble').getBoundingClientRect(); return from.top >= Math.max(box.top, 0) - 1 && to.bottom <= Math.min(box.bottom, innerHeight) + 1; };
    const rows = [...list.querySelectorAll('.message')], bubbles = rows.filter(row => { const r = row.querySelector('.bubble').getBoundingClientRect(); return Math.min(r.bottom, box.bottom, innerHeight) - Math.max(r.top, box.top, 0) >= 12; });
    return { list: [...document.querySelectorAll('.thread-item strong')].map(n => n.textContent).sort(), listShown: shown(document.querySelector('#thread-list')), title: document.querySelector('#chat-title').textContent,
      ids: rows.map(row => row.dataset.messageId), loading: shown(document.querySelector('#boot-state')), bodyShown: shown(list) && !shown(document.querySelector('#boot-state')), below: Math.round(list.scrollHeight - list.scrollTop - list.clientHeight), height: Math.round(box.height), visibleBubbles: bubbles.length, latestShown: rows.length > 0 && bubbles.includes(rows.at(-1)), latestWhole: rows.length > 0 && whole(rows.at(-1)), wholeMessages: rows.filter(whole).length, search: document.querySelector('#thread-search').value, login: shown(document.querySelector('#onboarding')) };
  });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  async function compare(name, page, id = room, { list = true } = {}) {
    const wanted = await messagesOf(id); await opened(page);
    await page.waitForFunction(n => document.querySelectorAll('#message-list .message').length === n, wanted.length, { timeout: 15000 }).catch(() => {});
    await sleep(300); let seen = await view(page);
    // A layout change can be measured just before the list follows it. Only a lasting state counts.
    if (!seen.latestWhole) { await sleep(500); seen = await view(page); }
    const listOk = !list || same(seen.list, titles), { width, height } = page.viewportSize(), short = height <= 480 && width <= 1024;
    // Ordinary desktop windows keep the layout and the rule they had: part of the newest message in at least 120px.
    const bodyOk = same(seen.ids, wanted) && seen.bodyShown && (short || width <= 800 ? seen.latestWhole && !seen.listShown : seen.latestShown) && seen.height >= (!short && width <= 800 ? 240 : 120);
    record(name, listOk && bodyOk, { listOk, bodyOk, list: seen.list.length + '/' + titles.length, messages: seen.ids.length + '/' + wanted.length, height: seen.height, visibleBubbles: seen.visibleBubbles, wholeMessages: seen.wholeMessages, latestShown: seen.latestShown, latestWhole: seen.latestWhole, ...(seen.latestWhole ? {} : { below: seen.below }), ...(seen.search ? { search: seen.search } : {}), ...(seen.login ? { login: true } : {}), ...(seen.loading ? { loading: true } : {}), ...(seen.page ? { page: seen.page } : {}), ...(page.errors.length ? { errors: page.errors } : {}) });
    await page.screenshot({ path: join(out, name.replace(/[^a-z0-9]+/gi, '-') + '.png') });
  }
  const pick = (page, title) => page.locator('.thread-item').filter({ hasText: title }).first().click();
  const step = async (name, action) => { try { await action(); } catch (error) { record(name, false, { error: error.message.split('\n')[0] }); } };

  // Requests that pass through a service worker escape Playwright's routing in WebKit, so the page itself loses them.
  const fail = (page, path) => page.evaluate(path => { window.realFetch ??= window.fetch; window.fetch = (url, options) => path && options?.method === 'POST' && String(url).endsWith(path) ? Promise.reject(new TypeError('Failed to fetch')) : window.realFetch(url, options); }, path);
  const photo = { name: 'photo.png', mimeType: 'image/png', buffer: quadrantPng() };
  // Choosing the room that is already open, in the list or by a link, returns to the newest message and keeps the draft and the photo.
  async function again(page, choose, label = '') {
    const at = () => page.evaluate(() => { const list = document.querySelector('#message-list'); return { tab: document.querySelector('#workroom-tabs [aria-selected=true]')?.dataset.wrTab, shown: list.getClientRects().length > 0, end: list.scrollHeight - list.scrollTop - list.clientHeight < 100, text: document.querySelector('#message-text').value, photo: !document.querySelector('#composer-image-strip').hidden }; });
    const back = (name, seen, want) => record(label + name, seen.tab === 'chat' && seen.shown && seen.end && Object.entries(want).every(([key, value]) => seen[key] === value), seen);
    await page.fill('#message-text', '쓰던 글'); await page.click('[data-wr-tab="activity"]'); await choose(); await sleep(700); back('same room from the list keeps the draft', await at(), { text: '쓰던 글', photo: false });
    await page.locator('#message-list').evaluate(list => { list.scrollTop = 0; }); await sleep(200); await choose(); await sleep(700); back('same room from the list goes to the newest message', await at(), { text: '쓰던 글' });
    await page.setInputFiles('#image-file-input', photo); await page.locator('#composer-image-preview[src^="blob:"]').waitFor(); await page.fill('#message-text', '사진 설명');
    await page.click('[data-wr-tab="artifacts"]'); await choose(); await sleep(700); back('same room from the list keeps the photo', await at(), { text: '사진 설명', photo: true });
    // The address already names this room, so the browser reports no new hash.
    await page.click('[data-wr-tab="activity"]'); await page.evaluate(() => { const link = document.createElement('a'); link.href = location.href; document.body.append(link); link.click(); link.remove(); }); await sleep(700); back('link to the same room', await at(), { text: '사진 설명', photo: true });
    await page.click('[data-wr-tab="activity"]'); await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('resize')); }); await sleep(900);
    const stayed = await at(); record(label + 'returning to the app keeps the open tab', stayed.tab === 'activity' && stayed.photo, stayed);
    await page.click('[data-wr-tab="chat"]'); await page.click('#composer-image-remove'); await page.fill('#message-text', '');
  }
  const flow = async () => {
  const page = await signIn({ at: cut }); await listed(page);
  await step('new profile', async () => { await pick(page, '합성 팀 대화'); await compare('new profile', page); });
  await step('live message', async () => { await sleep(1500); await say(room, '새 메시지 도착', agents[1].key); await compare('live message', page); });
  await step('reload', async () => { await page.reload(); await listed(page); await compare('reload', page); });
  // The second cut hits a page that is still loading.
  for (const name of ['reconnect', 'reconnect while loading']) await step(name, async () => {
    if (name !== 'reconnect') { await page.reload(); await listed(page); }
    cut.down = true; for (const socket of cut.sockets) socket.destroy(); await sleep(500);
    cut.down = false; await say(room, '끊긴 동안 온 메시지', agents[2].key); await compare(name, page);
  });
  await step('server back after a failed load', async () => {
    cut.down = true; for (const socket of cut.sockets) socket.destroy(); await page.reload().catch(() => {}); await sleep(1500);
    cut.down = false; await compare('server back after a failed load', page);
    if (!(await page.locator('#message-list').count())) {
      await page.click('#offline-retry'); await sleep(3000);
      record('retry button on the offline page', await page.locator('#message-list').count() > 0);
      await page.goto('about:blank'); await page.goto(cut.base + '/#thread=' + room);
    }
    await listed(page);
  });
  await step('reading older messages', async () => {
    const list = page.locator('#message-list'); await list.evaluate(node => { node.scrollTop -= 1500; }); await sleep(500);
    const before = await list.evaluate(node => node.scrollTop); await say(room, '읽는 동안 온 메시지', agents[3].key); await sleep(1500);
    const after = await list.evaluate(node => node.scrollTop), jump = await page.locator('#jump-latest').isVisible();
    record('reading older messages', before === after && jump && !(await view(page)).latestShown, { before, after, jump });
    // Press the left part: the button must stay under the pointer until the release.
    if (jump) await page.click('#jump-latest', { position: { x: 12, y: 12 } }); await compare('jump to latest', page);
  });
  await step('direct chat', async () => { await pick(page, '합성 도츠'); await compare('direct chat', page, dm); });
  await step('reload after search', async () => {
    await pick(page, '합성 팀 대화'); await page.fill('#thread-search', '일반'); await sleep(200); await page.reload(); await sleep(2500);
    await compare('reload after search', page); await page.fill('#thread-search', '');
  });
  await page.context().close();
  };

  const reopen = () => step('open the same room again', async () => { const page = await signIn(); await listed(page); await pick(page, '합성 고정 방'); await page.locator('#attach-image-button').waitFor(); await again(page, () => pick(page, '합성 고정 방')); await page.context().close(); });
  // The page starts in a background tab or a prerender and is shown later.
  const background = () => step('opened in background', async () => {
    const first = await signIn(); await listed(first); await pick(first, '합성 고정 방'); await sleep(500); const context = first.context(); await first.close();
    const hidden = await open({ context, init: () => { let value = true; Object.defineProperty(document, 'hidden', { get: () => value, configurable: true }); Object.defineProperty(document, 'visibilityState', { get: () => value ? 'hidden' : 'visible', configurable: true }); window.showPage = () => { value = false; document.dispatchEvent(new Event('visibilitychange')); }; } });
    await sleep(1500); await hidden.evaluate(() => window.showPage()); await listed(hidden); await compare('opened in background', hidden, still); await context.close();
  });

  const sizes = async () => {
    const sized = await signIn(); await listed(sized); await pick(sized, '합성 고정 방'); await sized.locator('#workroom-pipeline:not([hidden])').waitFor({ timeout: 8000 });
    for (const [width, height] of [[1920, 1080], [1366, 768], [1280, 720], [1280, 600], [1024, 500], [900, 420], [390, 844], [390, 664], [375, 553], [360, 480], [844, 390]]) await step(`size ${width}x${height}`, async () => {
      await sized.setViewportSize({ width, height }); await sleep(200);
      const parts = await sized.evaluate(() => Object.fromEntries([...document.querySelector('#chat-active').children].filter(n => n.getClientRects().length).map(n => [n.id || n.className, Math.round(n.getBoundingClientRect().height)])));
      await compare(`size ${width}x${height}`, sized, still); results.at(-1).parts = parts;
      const composer = await sized.locator('#message-text').evaluate(n => { n.scrollIntoView({ block: 'nearest' }); const r = n.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
      record(`composer reachable ${width}x${height}`, composer); await sized.evaluate(() => { document.querySelector('#chat-active').scrollTop = 0; });
    });
    await sized.context().close();
  };
  const fresh = async () => {
    for (let i = 1; i <= 6; i++) await step(`fresh sign-in ${i}`, async () => {
      const page = await signIn(); await listed(page); await pick(page, '합성 고정 방'); await compare(`fresh sign-in ${i}`, page, still);
      await page.locator('#workroom-pipeline:not([hidden])').waitFor({ timeout: 8000 }); await page.context().close();
    });
  };
  // A sync can redraw the list while the button is held down. The press must still open the room.
  const press = () => step('press during a list refresh', async () => {
    const page = await signIn(); await listed(page); await sleep(1500);
    const box = await page.locator('.thread-item').filter({ hasText: '합성 고정 방' }).boundingBox();
    await page.mouse.move(box.x + 60, box.y + 30); await page.mouse.down();
    const redrawn = page.waitForResponse(response => response.url().includes('/api/v1/threads?')); await page.evaluate(() => window.dispatchEvent(new Event('online'))); await redrawn; await sleep(600);
    await page.mouse.up(); await compare('press during a list refresh', page, still); await page.context().close();
  });
  const release = async () => {
    if (!previous) return;
    const at = await origin(); at.assets = previous;
    await step('installed app after a release', async () => {
      const app = await signIn({ at }); await listed(app); await sleep(1500); await pick(app, '합성 고정 방');
      const controlled = await app.evaluate(async () => { if (!('serviceWorker' in navigator)) return false; for (let i = 0; i < 40 && !navigator.serviceWorker.controller; i++) await new Promise(done => setTimeout(done, 100)); return !!navigator.serviceWorker.controller; });
      const caches = () => app.evaluate(async () => 'caches' in window ? caches.keys() : []);
      const before = await caches(); at.assets = current; await app.reload();
      // The app reloads itself once the new service worker takes over.
      for (let i = 0; i < 40; i++) { const names = await caches().catch(() => []); if (names.length === 1 && names[0] !== before[0]) break; await sleep(250); }
      await sleep(1000); await listed(app); await compare('installed app after a release', app, still);
      const after = await caches(); record('old app cache is replaced', controlled && before.length === 1 && after.length === 1 && before[0] !== after[0], { controlled, before, after });
      await app.reload(); await listed(app); await compare('installed app second open', app, still); await app.context().close();
    });
  };
  // While a release goes out, the installed worker answers a lost request with the file it stored, so the page mixes two releases.
  // Every changed file is once the only old one and once the only new one. A failing mix is repeated without a release, to tell an older limit from a new fault.
  const mixed = async () => {
    if (!previous) return;
    const files = async (root, base = '') => (await Promise.all((await readdir(join(root, base), { withFileTypes: true })).map(entry => entry.isDirectory() ? files(root, base + entry.name + '/') : [base + entry.name]))).flat();
    const bytes = (root, name) => readFile(join(root, name)).catch(() => null), listOf = async root => JSON.parse(/PWA_ASSETS=(\[.*?\])/.exec(await readFile(join(root, 'pwa-assets.js'), 'utf8'))[1]).map(path => path.slice(1));
    const shell = new Set([...await listOf(previous), ...await listOf(current), 'sw.js', 'pwa-assets.js']), changed = [];
    for (const name of new Set([...await files(previous), ...await files(current)])) { const [a, b] = [await bytes(previous, name), await bytes(current, name)]; if (shell.has(name) && !(a && b && a.equals(b))) changed.push(name); }
    // A lost page itself never falls back to the stored one, except when the server does not answer in time.
    const cases = changed.flatMap(name => [{ name, how: name === 'index.html' ? 'stall' : '503' }, { name, how: 'only new' }]); if (changed.includes('pwa.js')) cases.push({ name: 'pwa.js', how: 'drop' });
    record('mixed files', changed.length > 0, { changed });
    const device = phones[engine] && playwright.devices[phones[engine][0]];
    // The older app loses a press when it redraws the list before the release. A click without a press leaves that fault out.
    const choose = (page, title) => page.locator('.thread-item').filter({ hasText: title }).first().evaluate(node => node.click());
    const attempt = async ({ name, how }, next) => {
      const at = await origin(); at.assets = previous; const page = await signIn({ at, device }); try {
        // Many sign-ins at once can be refused by the local Worker. This part still runs the older app only.
        for (let i = 0; i < 3 && !(await listed(page)); i++) { await page.goto('about:blank'); await page.goto(at.base + '/#access_key=' + ownerKey); }
        await choose(page, '합성 고정 방'); await page.waitForFunction(() => location.hash.startsWith('#thread='));
        const controlled = await page.waitForFunction(() => navigator.serviceWorker?.controller, null, { timeout: 8000 }).then(() => true, () => false); await sleep(300); page.errors.length = 0;
        if (how === 'only new') { if (next === current) at.from[name] = current; } else { at.assets = next; at.lose[name] = how; }
        await page.reload({ timeout: 20000 }); await listed(page); await opened(page); const wanted = await messagesOf(still);
        const arrived = n => page.waitForFunction(n => document.querySelectorAll('#message-list .message').length === n, n, { timeout: 6000 }).catch(() => {}); await arrived(wanted.length); await sleep(500);
        // The older app does not always scroll to the newest message, so that is noted and not required here.
        const good = seen => seen.list.length === titles.length && same(seen.ids, wanted) && seen.bodyShown && seen.visibleBubbles > 0;
        // A new worker reloads the page once, so a bad look is repeated. Only a lasting state counts.
        let seen = await view(page).catch(() => null), looks = 1; if (!seen || !good(seen)) { await sleep(4000); seen = await view(page); looks = 2; } const first = good(seen);
        await page.screenshot({ path: join(out, `mixed ${name} ${how} ${next === current ? '' : 'same release'}`.trim().replace(/[^a-z0-9]+/gi, '-') + '.png') });
        if (how !== 'only new') for (let i = 0; i < 40 && !at.lost; i++) { if (i === 8) await page.evaluate(() => { navigator.serviceWorker.getRegistration().then(found => found?.update()).catch(() => {}); }); await sleep(250); }
        // Another room has to open as well.
        if (first && device) await page.click('#chat-back'); if (first) { await choose(page, '합성 일반 방'); await arrived(1); } const other = await view(page);
        const stored = how === 'only new' || !(await bytes(previous, name)) || name === 'sw.js' || name === 'pwa-assets.js' ? undefined : await page.evaluate(path => fetch(path).then(reply => reply.text()), '/' + name).then(async text => how === 'stall' || text === await readFile(join(previous, name), 'utf8'), () => false);
        return { ok: controlled && first && other.bodyShown && other.ids.length === 1 && other.visibleBubbles > 0 && stored !== false && (how === 'only new' || at.lost > 0), controlled, looks, ...(seen.loading ? { loading: true } : {}), rooms: `${seen.list.length}/${titles.length}`, messages: `${seen.ids.length}/${wanted.length}`, visibleBubbles: seen.visibleBubbles, latestShown: seen.latestShown, other: first ? other.ids.length : 'not tried', ...(stored === undefined ? {} : { stored }), ...(page.errors.length ? { errors: [...new Set(page.errors)] } : {}) };
      } finally { await page.context().close(); }
    };
    const queue = [...cases]; await Promise.all(Array.from({ length: 7 }, async () => { for (let item; (item = queue.shift());) await step(`mixed ${item.name} ${item.how}`, async () => {
      const { ok, ...detail } = await attempt(item, current); if (!ok) detail.withoutRelease = await attempt(item, previous).catch(error => ({ ok: false, error: error.message.split('\n')[0] })); record(`mixed ${item.name} ${item.how}`, ok, detail); }); }));
  };
  // The same mixes on a phone that is turned and typed on. Nothing is repeated: the look after 1.2 s and the one 3 s later both count.
  const changedFiles = async () => {
    const files = async (root, base = '') => (await Promise.all((await readdir(join(root, base), { withFileTypes: true })).map(entry => entry.isDirectory() ? files(root, base + entry.name + '/') : [base + entry.name]))).flat();
    const bytes = (root, name) => readFile(join(root, name)).catch(() => null), listOf = async root => JSON.parse(/PWA_ASSETS=(\[.*?\])/.exec(await readFile(join(root, 'pwa-assets.js'), 'utf8'))[1]).map(path => path.slice(1));
    const shell = new Set([...await listOf(previous), ...await listOf(current), 'sw.js', 'pwa-assets.js']), changed = [];
    for (const name of new Set([...await files(previous), ...await files(current)])) { const [a, b] = [await bytes(previous, name), await bytes(current, name)]; if (shell.has(name) && !(a && b && a.equals(b))) changed.push(name); }
    return changed;
  };
  // An installed app of the older release, with the room open, that finds the new release except for the older files.
  const halfUpdated = async (older, onlyNew, slow = {}) => {
    const at = await origin(); at.assets = previous; const page = await signIn({ at, size: { width: 412, height: 839 }, device: phones[engine] && { ...playwright.devices[phones[engine][0]], viewport: { width: 412, height: 839 } } });
    for (let i = 0; i < 3 && !(await listed(page)); i++) { await page.goto('about:blank'); await page.goto(at.base + '/#access_key=' + ownerKey); }
    await page.locator('.thread-item').filter({ hasText: '합성 고정 방' }).first().evaluate(node => node.click()); await page.waitForFunction(() => location.hash.startsWith('#thread='));
    const controlled = await page.waitForFunction(() => navigator.serviceWorker?.controller, null, { timeout: 8000 }).then(() => true, () => false); await sleep(300); page.errors.length = 0; const stored = () => page.evaluate(() => caches.keys()).catch(() => []), before = await stored();
    if (onlyNew) for (const name of onlyNew) at.from[name] = current; else { at.assets = current; for (const name of older) at.lose[name] = name === 'index.html' ? 'stall' : '503'; }
    at.slow = slow; if (slow['update-guard.js']) at.hold = new Promise(done => { at.release = done; });
    // Requests of the page that is being left are reported as errors in WebKit. The new page starts from none.
    page.once('framenavigated', () => { page.errors.length = 0; }); const loads = page.loads; await page.reload({ timeout: 30000, waitUntil: at.hold ? 'commit' : 'load' }); // WebKit's load event waits for the held file
    // With nothing lost the new worker takes over and reloads the page once. That is the end of the update, not part of a mix.
    if (older && !older.length) for (let i = 0; i < 80 && !(page.loads >= loads + 2 && !same(await stored(), before)); i++) await sleep(250);
    await listed(page); const wanted = await messagesOf(still);
    await page.waitForFunction(n => document.querySelectorAll('#message-list .message').length === n, wanted.length, { timeout: 12000 }).catch(() => {}); await opened(page);
    return { at, page, controlled, wanted };
  };
  const sizesOnPhone = [['upright', 412, 839], ['on its side', 839, 412], ['keyboard', 412, 539]];
  const turn = async (page, [name, width, height]) => { await page.setViewportSize({ width, height }); if (name === 'keyboard') await page.focus('#message-text'); else await page.evaluate(() => document.activeElement?.blur()); };
  const pairFiles = ['workroom.css', 'app.js', 'workroom.js', 'pwa.js', 'index.html'];
  const turned = async () => {
    if (!previous) return; const changed = await changedFiles(), pairs = pairFiles.flatMap((a, i) => pairFiles.slice(i + 1).map(b => [a, b]));
    const cases = [{ label: 'nothing older', older: [] }, ...changed.map(name => ({ label: `older ${name}`, older: [name] })), ...pairs.filter(pair => pair.every(name => changed.includes(name))).map(pair => ({ label: `older ${pair.join(' + ')}`, older: pair }))];
    record('turned files', changed.length > 0, { changed, cases: cases.length }); await turnEach(cases);
  };
  const turnedback = async () => {
    if (!previous) return; const changed = await changedFiles(), alone = (await turnEach([{ label: 'older release alone', onlyNew: [] }], () => true))[0];
    await turnEach(changed.map(name => ({ label: `only new ${name}`, onlyNew: [name] })), () => !alone);
  };
  const turnEach = async (cases, noteOnly = () => false) => {
    const outcomes = [], queue = [...cases]; await Promise.all(Array.from({ length: 6 }, async () => { for (let item; (item = queue.shift());) await step(`turned ${item.label}`, async () => {
      const { page, at, controlled, wanted } = await halfUpdated(item.older, item.onlyNew); try {
        const looks = {}; let ok = controlled;
        for (const size of sizesOnPhone) { await turn(page, size); looks[size[0]] = []; for (const wait of [1200, 3000]) { await sleep(wait); const seen = await view(page); const good = same(seen.ids, wanted) && seen.bodyShown && seen.latestWhole && seen.below <= 1; ok &&= good; looks[size[0]].push({ good, height: seen.height, below: seen.below, whole: seen.latestWhole, ...(same(seen.ids, wanted) ? {} : { messages: seen.ids.length }) }); if (wait === 1200) await page.screenshot({ path: join(out, `turned ${item.label} ${size[0]}`.replace(/[^a-z0-9]+/gi, '-') + '.png') }); } }
        const lost = item.onlyNew || !item.older.length || at.lost > 0;
        const pass = ok && lost && !page.errors.length, detail = { ...Object.fromEntries(Object.entries(looks).map(([name, [first, later]]) => [name, { first, ...(same(first, later) ? {} : { later }) }])), ...(controlled ? {} : { controlled }), ...(lost ? {} : { lost }), ...(page.errors.length ? { errors: [...new Set(page.errors)] } : {}) }; outcomes.push(pass);
        if (pass || !noteOnly()) record(`turned ${item.label}`, pass, detail); else console.log(`NOTE ${engine} turned ${item.label} ${JSON.stringify(detail)}`);
      } finally { await page.context().close(); }
    }); })); return outcomes;
  };
  // The first message in sight, the scroll position and the distance to the end.
  const place = page => page.evaluate(() => { const list = document.querySelector('#message-list'), edge = list.getBoundingClientRect().top; return { first: [...list.querySelectorAll('.message')].findIndex(row => row.getBoundingClientRect().bottom > edge + 1), top: Math.round(list.scrollTop), below: Math.round(list.scrollHeight - list.scrollTop - list.clientHeight) }; });
  // update-guard.js answers after 3.4 s, and never before the phone was turned. Nothing is repeated.
  const late = async () => {
    if (!previous) return; const changed = await changedFiles();
    const cases = [['app.js'], ['app.js', 'pwa.js'], ['app.js', 'workroom.js'], ['workroom.css'], ['workroom.css', 'app.js']].filter(older => older.every(name => changed.includes(name)));
    const [upright, side, keyboard] = sizesOnPhone, queue = cases.flatMap(older => ['turned', 'turned and typed on', 'scrolled up by hand'].map(what => ({ older, what })));
    await Promise.all(Array.from({ length: 3 }, async () => { for (let item; (item = queue.shift());) { const { older, what } = item, label = `late with older ${older.join(' + ')}: ${what}`; await step(label, async () => {
      const { at, page, controlled, wanted } = await halfUpdated(older, undefined, { 'update-guard.js': 3400 }); try {
        const arrived = () => page.evaluate(() => performance.getEntriesByType('resource').some(entry => entry.name.endsWith('/update-guard.js') && entry.responseEnd > 0));
        const look = async () => { const seen = await view(page); return { good: same(seen.ids, wanted) && seen.bodyShown && seen.latestWhole && seen.below <= 1, height: seen.height, below: seen.below, whole: seen.latestWhole }; };
        const settle = async () => { at.release(); await page.waitForFunction(() => performance.getEntriesByType('resource').some(entry => entry.name.endsWith('/update-guard.js') && entry.responseEnd > 0), null, { timeout: 10000 }); await sleep(1000); };
        const seen = {}; let ok; await sleep(450);
        if (what === 'scrolled up by hand') {
          await page.evaluate(() => { document.querySelector('#message-list').scrollTop -= 800; }); await sleep(200); seen.start = await place(page);
          await turn(page, side); await sleep(300); seen.early = !(await arrived()); seen.before = await place(page); await settle(); seen.after = await place(page);
          await turn(page, upright); await sleep(1200); seen.back = await place(page);
          // The older sheet itself moves the reader when the phone is turned, before the fallback is there. Then only its arrival is judged.
          ok = seen.start.below > 500 && seen.after.first === seen.before.first && seen.after.below > 1 && seen.back.below > 100 && (older.includes('workroom.css') || seen.back.first === seen.start.first);
        } else {
          seen.start = await look(); await turn(page, side); await sleep(300); if (what !== 'turned') { await turn(page, keyboard); await sleep(300); }
          seen.early = !(await arrived()); seen.before = await look(); await settle(); seen.after = await look();
          await turn(page, what === 'turned' ? keyboard : upright); await sleep(1200); seen.next = await look(); ok = seen.after.good && seen.next.good;
        }
        record(label, ok && controlled && seen.early && !page.errors.length, { ...seen, ...(page.errors.length ? { errors: page.errors } : {}) });
      } finally { await page.context().close(); }
    }); } }));
  };
  // Another tab is open while the room loads again: the tab strip must not move under the finger.
  const steady = async () => { for (const [name, size] of [['desktop', viewport], ['phone', { width: 412, height: 839 }]]) await step(`tab strip ${name}`, async () => {
    const at = await origin(), page = await signIn({ at, size }); await listed(page); await pick(page, '합성 팀 대화'); await page.locator('#attach-image-button').waitFor(); await page.locator('#workroom-pipeline:not([hidden])').waitFor();
    await page.setInputFiles('#image-file-input', photo); await page.locator('#composer-image-preview[src^="blob:"]').waitFor(); await page.fill('#message-text', '사진 설명'); await page.click('[data-wr-tab="activity"]'); await sleep(500);
    at.slow = { workroom: 800 };
    const watch = async action => { await page.evaluate(() => { window.tops = []; const look = () => { const top = Math.round(document.querySelector('#workroom-tabs').getBoundingClientRect().top); if (window.tops.at(-1) !== top) window.tops.push(top); window.watching = requestAnimationFrame(look); }; look(); }); await action(); await sleep(2500); return page.evaluate(() => { cancelAnimationFrame(window.watching); return { tops: window.tops, tab: document.querySelector('#workroom-tabs [aria-selected=true]').dataset.wrTab, composer: document.querySelector('#compose-form').getClientRects().length > 0 }; }); };
    const still = seen => seen.tops.length === 1 && seen.tab === 'activity' && !seen.composer;
    const again = await watch(() => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('resize')); })); record(`tab strip ${name}: reconnect and refresh`, still(again), again);
    const cutOff = await watch(async () => { for (const socket of at.sockets) socket.destroy(); await page.evaluate(() => window.dispatchEvent(new Event('online'))); }); record(`tab strip ${name}: connection lost`, still(cutOff), cutOff);
    const message = await watch(() => say(room, '활동 탭을 보는 동안 온 메시지', agents[1].key)); record(`tab strip ${name}: new message`, still(message), message);
    await page.click('[data-wr-tab="chat"]'); await sleep(500);
    const after = await page.evaluate(() => ({ text: document.querySelector('#message-text').value, photo: !!document.querySelector('#composer-image-preview[src^="blob:"]') && !document.querySelector('#composer-image-strip').hidden, composer: document.querySelector('#compose-form').getClientRects().length > 0, send: !document.querySelector('#send-button').disabled, reply: !document.querySelector('#message-list .message:last-child .message-action').disabled, last: document.querySelector('#message-list .message:last-child').textContent.includes('활동 탭을 보는 동안') }));
    record(`tab strip ${name}: draft, photo and reply afterwards`, after.text === '사진 설명' && after.photo && after.composer && after.send && after.reply && after.last, after); await page.context().close();
  }); };
  // Changing the language must not change who may send. Each case has its own page and nothing is repeated.
  const language = async () => {
    const add = async body => (await api('/threads', body)).thread.id, caption = '사진 설명 · 언어 시험 1';
    const lane = async (name, options, title) => {
      const room = await add({ body: { title, members: agents.map(a => a.id) } }), direct = await add({ body: { kind: 'direct', members: [agents[1].id] } });
      const watched = await add({ key: agents[2].key, body: { kind: 'direct', members: [agents[3].id] } });
      for (const [id, key] of [[room, agents[0].key], [direct, agents[1].key], [watched, agents[2].key]]) for (const text of ['첫 메시지', '둘째 메시지']) await say(id, text, key);
      const state = page => page.evaluate(() => ({ text: document.querySelector('#message-text').value, photo: !!document.querySelector('#composer-image-preview[src^="blob:"]') && !document.querySelector('#composer-image-strip').hidden, enabled: !document.querySelector('#message-text').disabled, form: !document.querySelector('#compose-form').hidden, watching: !document.querySelector('#observe-actions').hidden, reply: !document.querySelector('#message-list .message:last-of-type .message-action').disabled, tab: document.querySelector('#workroom-tabs [aria-selected=true]')?.dataset.wrTab, language: document.documentElement.lang.slice(0, 2), messages: document.querySelectorAll('#message-list .message').length }));
      const replies = page => page.evaluate(() => { [...document.querySelectorAll('#message-list .message')].at(-1).querySelector('.message-action').click(); const works = !document.querySelector('#reply-bar').hidden; if (works) document.querySelector('#cancel-reply').click(); return works; });
      const enter = async id => { const page = await signIn(options); await listed(page); await page.goto('about:blank'); await page.goto(main.base + '/#thread=' + id); await page.locator('#message-list .message').nth(1).waitFor(); await sleep(500); return page; };
      const compose = async (page, photoToo = true) => { if (photoToo) { await page.setInputFiles('#image-file-input', photo); await page.locator('#composer-image-preview[src^="blob:"]').waitFor(); } await page.fill('#message-text', caption); };
      // On a phone the language is chosen outside the room, so the way back is through the list.
      const translate = async page => { if (options.device) await page.click('#chat-back'); await page.selectOption('[data-language-switch]', 'en'); await sleep(400); return state(page); };
      const back = async page => { if (options.device) await pick(page, title); else await page.click('[data-wr-tab="chat"]'); await sleep(700); return { ...await state(page), replied: await replies(page) }; };
      const online = async page => { await page.evaluate(() => window.dispatchEvent(new Event('online'))); await sleep(900); };
      const run = (what, action) => step(`language ${name}: ${what}`, async () => { let page; const open = async id => page = await enter(id); try { const [ok, detail] = await action(open); record(`language ${name}: ${what}`, ok && !page.errors.length, { ...detail, ...(page.errors.length ? { errors: page.errors } : {}) }); } finally { await page?.context().close(); } });
      for (const [what, tab, arrives, photoToo] of [['activity tab, new message', 'activity', true, true], ['activity tab, no new message', 'activity', false, true], ['activity tab, text only', 'activity', false, false], ['team chat tab', 'chat', false, true]]) await run(what, async open => {
        const page = await open(room); await compose(page, photoToo); if (tab !== 'chat') await page.click(`[data-wr-tab="${tab}"]`); await sleep(400); const count = (await state(page)).messages;
        if (arrives) { await say(room, '언어를 바꾸기 전에 온 메시지', agents[1].key); await page.waitForFunction(n => document.querySelectorAll('#message-list .message').length > n, count); await sleep(400); }
        const before = await state(page), changed = await translate(page), returned = await back(page); await online(page); const reconnected = { ...await state(page), replied: await replies(page) };
        const kept = seen => seen.text === caption && seen.photo === photoToo && seen.enabled && seen.reply && !seen.watching && seen.language === 'en';
        return [before.text === caption && before.tab === tab && kept(changed) && changed.form === (tab === 'chat') && [returned, reconnected].every(seen => kept(seen) && seen.form && seen.replied), { before, changed, returned, reconnected }];
      });
      const closed = seen => !seen.form && !seen.enabled && !seen.replied && seen.watching && !seen.photo && !seen.text, look = async page => ({ ...await state(page), replied: await replies(page) });
      await run('direct chat only watched', async open => { const page = await open(watched), before = await look(page), changed = { ...await translate(page), replied: await replies(page) }; await online(page); const reconnected = await look(page); return [closed(before) && !before.reply && !changed.reply && closed(changed) && changed.language === 'en' && closed(reconnected), { before, changed, reconnected }]; });
      // The hub cannot take a member out of a room yet, so its answers are changed on the way in.
      const removed = (page, id) => page.evaluate(id => { const real = window.fetch; window.fetch = async (url, options) => { const reply = await real(url, options); if (!String(url).includes('/threads/' + id + '?')) return reply; const value = await reply.json(); value.thread.members = value.thread.members.filter(member => member.kind === 'agent'); value.thread.image_upload_enabled = false; window.takenOut = true; return new Response(JSON.stringify(value), { status: reply.status, headers: reply.headers }); }; }, id);
      for (const [what, id] of [['taken out of the room', room], ['taken out of the direct chat', direct]]) await run(what, async open => {
        const page = await open(id); await compose(page); if (id === room) await page.click('[data-wr-tab="activity"]'); const before = await state(page); await removed(page, id); await online(page); await page.waitForFunction(() => window.takenOut, null, { timeout: 5000 }); await sleep(400); const after = await look(page), changed = { ...await translate(page), replied: await replies(page) };
        const cleared = seen => !seen.photo && !seen.text && (id === room || closed(seen)); return [before.photo && before.text === caption && cleared(after) && cleared(changed), { before, after, changed }];
      });
    };
    await Promise.all([lane('desktop', {}, '언어 방 데스크톱'), ...(phones[engine] ?? []).map((device, i) => lane(device, { device: playwright.devices[device] }, `언어 방 휴대폰 ${i}`))]);
  };
  // The first request for a room's messages is lost, and nobody touches the page. A chat that stays empty is the fault.
  const retry = async () => {
    const lanes = [['desktop', {}], ...(phones[engine] ?? []).map(name => [name, { device: playwright.devices[name] }])], made = {};
    for (const [name] of lanes) { const add = async title => (await api('/threads', { body: { title: `${title} ${name}`, members: agents.map(a => a.id) } })).thread.id; made[name] = { own: await add('재시도 방'), empty: await add('빈 방'), quiet: await add('안 읽은 방'), live: await add('새 메시지 방') }; await say(made[name].quiet, '첫 메시지'); for (const id of [made[name].own, made[name].live]) for (let i = 0; i < 12; i++) await say(id, `재시도 방 ${i}\n본문`, agents[i % 4].key); }
    // A second person, who takes part in none of these rooms.
    const guest = (await api('/invites/redeem', { key: null, body: { code: (await api('/invites', { body: {} })).invite.code, name: '합성 손님' } })).access_key;
    const queue = []; for (const [name, options] of lanes) {
      const { own, empty, quiet, live } = made[name], cases = {}, init = () => {
        window.asked = []; window.live = 0; window.last = Date.now(); const real = window.fetch, Socket = window.WebSocket;
        window.WebSocket = class extends Socket { constructor(...args) { super(...args); this.addEventListener('open', () => { window.live++; }); this.addEventListener('close', () => { window.live--; }); } };
        window.fetch = (url, options) => { window.last = Date.now(); if (/\/threads\?after=0/.test(String(url))) window.asked.push(['list', Date.now()]); const found = /\/threads\/([^/?]+)\?after=/.exec(String(url)); if (found) window.asked.push([found[1], Date.now()]); return real(url, options); };
        let hidden = false, online = true; Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true }); Object.defineProperty(document, 'visibilityState', { get: () => hidden ? 'hidden' : 'visible', configurable: true }); Object.defineProperty(navigator, 'onLine', { get: () => online, configurable: true });
        window.setHidden = value => { hidden = value; document.dispatchEvent(new Event('visibilitychange')); }; window.setOnline = value => { online = value; window.dispatchEvent(new Event(value ? 'online' : 'offline')); };
      };
      const asked = (page, id) => page.evaluate(id => window.asked.filter(([room]) => room === id).map(([, at]) => at), id), until = async (page, id, n, timeout) => { for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) if ((await asked(page, id)).length >= n) return true; return false; };
      const failedText = page => page.locator('#message-list .error').waitFor({ timeout: 20000 }).then(() => true, () => false), filled = (page, n, timeout) => page.waitForFunction(n => document.querySelectorAll('#message-list .message').length === n, n, { timeout }).then(() => true, () => false);
      const path = id => '/api/v1/threads/' + id, choose = (page, id) => page.evaluate(id => { location.hash = '#thread=' + id; }, id);
      // Loses the messages of one room for so long after the first request. Only that room's messages are lost, as rule sees them.
      const lose = (id, how, ms = Infinity) => { let from; return asked => { if (asked !== path(id)) return; from ??= Date.now(); return Date.now() - from < ms ? how : undefined; }; };
      const start = async () => { const at = await origin(), page = await signIn({ ...options, at, init }); await listed(page); await opened(page); await page.waitForFunction(() => window.live > 0 && Date.now() - window.last > 1500, null, { timeout: 20000 }); return { at, page }; };
      // Every refresh of the room list also asks for the open room once. What is left was asked by the retry.
      const extra = async (page, id, since) => (await asked(page, id)).filter(at => at > since).length - (await asked(page, 'list')).filter(at => at > since).length;
      // A chain that was left behind asks for whatever room is selected now, or for none at all. So these count every room.
      const extraAnywhere = (page, since) => page.evaluate(since => window.asked.filter(([, at]) => at > since).reduce((sum, [room]) => sum + (room === 'list' ? -1 : 1), 0), since), now = page => page.evaluate(() => Date.now());
      const settled = async (page, id) => { const wanted = await messagesOf(id), seen = await view(page); return { messages: `${seen.ids.length}/${wanted.length}`, right: same(seen.ids, wanted) && seen.bodyShown && seen.latestWhole, ...(seen.loading ? { loading: true } : {}) }; };
      for (const [what, how, limit] of [['cut for 3 s', 'drop', 15000], ['no answer', 'stall', 15000]]) cases[`first load after opening the app, ${what}`] = async ({ at, page }) => {
        await choose(page, still); await filled(page, 30, 8000); await sleep(500); at.rule = lose(still, how, 3000); await page.reload(); const failed = await failedText(page), from = Date.now(), back = await filled(page, 30, limit), took = Date.now() - from; await sleep(500);
        const seen = await settled(page, still); return [failed && back && seen.right, { failed, back, seconds: Math.round(took / 100) / 10, ...seen }]; };
      cases['room without messages'] = async ({ at, page }) => { at.rule = lose(empty, 'drop', 2000); await choose(page, empty); const failed = await failedText(page), back = await page.locator('#message-list .conversation-start').waitFor({ timeout: 12000 }).then(() => true, () => false); return [failed && back, { failed, back }]; };
      for (const status of [403, 404]) cases[`refused with ${status}`] = async ({ at, page }) => {
        let n = 0; at.rule = asked => asked === path(still) ? ++n === 1 ? { status: 503 } : { status } : undefined; await choose(page, still); const failed = await failedText(page), again = await until(page, still, 2, 6000); const times = await asked(page, still); await sleep(9000);
        const more = await extra(page, still, times[1]); return [failed && again && more <= 0, { failed, again, more }]; };
      // The room list fails as well, so a refresh cannot load the room and hide a retry that came too early.
      for (const [what, header] of [['seconds', () => 7], ['a date', () => new Date(Date.now() + 9000).toUTCString()]]) cases[`429 with Retry-After in ${what}`] = async ({ at, page }) => {
        let n = 0, after, first; at.rule = asked => { if (asked === '/api/v1/threads') return { status: 503 }; if (asked !== path(still) || ++n > 1) return; after = header(); first = Date.now(); return { status: 429, after }; };
        await choose(page, still); const failed = await failedText(page), back = await filled(page, 30, 16000), times = await asked(page, still), due = typeof after === 'number' ? first + after * 1000 : Date.parse(after), early = due - times.at(-1), lists = (await asked(page, 'list')).filter(at => at > times[0]).length;
        return [failed && back && times.length === 2 && early <= 0 && early > -4000, { failed, back, requests: times.length, asked: due - first, late: -early, lists }]; };
      // Longer than the test can wait, so the page gets a clock that the test moves. Its first request is refused, the later ones are answered.
      const month = 30 * 86400; for (const [what, header, due] of [['600 seconds', () => 600, 600], ['a date in 600 s', () => new Date(Date.now() + 600000).toUTCString(), 600], ['a month in seconds', () => month], ['a date in a month', () => new Date(Date.now() + month * 1000).toUTCString()]]) cases[`long Retry-After, ${what}`] = async ({ at, page }) => {
        await page.clock.install(); await page.reload(); await opened(page); await page.waitForFunction(() => window.live > 0 && Date.now() - window.last > 1500, null, { timeout: 20000 });
        let n = 0; at.rule = asked => asked === '/api/v1/threads' ? { status: 503 } : asked === path(still) && ++n === 1 ? { status: 429, after: header() } : undefined;
        await choose(page, still); const failed = await failedText(page), first = (await asked(page, still))[0], pass = async seconds => { for (let left = seconds; left > 0; left -= 15) { await page.clock.runFor(Math.min(left, 15) * 1000); await sleep(15); } await sleep(300); };
        // Hidden for a minute on the way, and back again.
        await pass(240); await page.evaluate(() => window.setHidden(true)); await pass(60); await page.evaluate(() => window.setHidden(false)); await sleep(300); const seconds = async () => (await asked(page, still)).map(time => Math.round((time - first) / 1000));
        await pass(due ? 290 : 900); const early = (await seconds()).slice(1), passed = Math.round((await now(page) - first) / 1000);
        // The end of a pause of ten minutes, or the person who does not want to wait for a month.
        if (due) await pass(150); else { if (options.device) await page.click('#chat-back'); await page.locator('.thread-item[aria-current="true"]').first().click(); }
        const back = await filled(page, 30, 8000), all = await seconds();
        return [failed && !early.length && back && all.length === 2 && (!due || all[1] >= due - 1), { failed, passed, early, back, all }]; };
      cases['another room is chosen'] = async ({ at, page }) => {
        at.rule = lose(still, 'drop'); await choose(page, still); const failed = await failedText(page), again = await until(page, still, 2, 6000); await choose(page, own); const loaded = await filled(page, 12, 5000); await sleep(300); const from = await now(page); await sleep(9000);
        const more = await extraAnywhere(page, from), seen = await settled(page, own); return [failed && again && loaded && more <= 0 && seen.right, { failed, again, loaded, more, ...seen }]; };
      cases['signed out'] = async ({ at, page }) => {
        at.rule = lose(still, 'drop'); await choose(page, still); const failed = await failedText(page), again = await until(page, still, 2, 6000); await page.evaluate(() => document.querySelector('#logout').click()); await page.locator('#onboarding').waitFor({ timeout: 8000 }); const from = await now(page); await sleep(9000);
        const more = await extraAnywhere(page, from); return [failed && again && more <= 0, { failed, again, more }]; };
      for (const [what, off, on] of [['hidden', 'setHidden(true)', 'setHidden(false)'], ['offline', 'setOnline(false)', 'setOnline(true)']]) cases[`${what} and back`] = async ({ at, page }) => {
        at.rule = lose(still, 'drop'); await choose(page, still); const failed = await failedText(page), again = await until(page, still, 2, 6000); await sleep(300); await page.evaluate(`window.${off}`); await sleep(200); const before = (await asked(page, still)).length; await sleep(9000); const resting = (await asked(page, still)).length;
        const back = await page.evaluate(`window.${on}; Date.now()`); await sleep(12500); const later = (await asked(page, still)).slice(resting).map(at => at - back);
        // One chain asks at once, about 3 s and about 9 s later. A second chain would ask more than that.
        const more = await extra(page, still, back - 1); at.rule = undefined; const recovered = await filled(page, 30, 14000);
        return [failed && again && before === resting && later[0] < 500 && later.length >= 3 && more <= 3 && recovered, { failed, again, whileAway: resting - before, later, more, recovered }]; };
      cases['loaded by a new message meanwhile'] = async ({ at, page }) => {
        at.rule = lose(live, 'drop'); await choose(page, live); const failed = await failedText(page), again = await until(page, live, 2, 6000); await sleep(300); at.rule = undefined; await say(live, '재시도를 기다리는 동안 온 메시지', agents[1].key); const loaded = await filled(page, 13, 4500); if (!loaded) return [false, { failed, again, loaded, live: await page.evaluate(() => window.live), times: await asked(page, live) }];
        await page.evaluate(() => { document.querySelector('#message-list').scrollTop = 0; document.querySelector('#message-list .message').dataset.sameRow = 'yes'; }); await sleep(300); const before = (await asked(page, live)).length; await sleep(9000);
        const after = (await asked(page, live)).length, kept = await page.evaluate(() => ({ top: document.querySelector('#message-list').scrollTop, sameRow: !!document.querySelector('[data-same-row]') })); return [failed && again && loaded && before === after && kept.top === 0 && kept.sameRow, { failed, again, loaded, before, after, ...kept }]; };
      // Away from the messages: a phone shows the room list, a desktop another tab. Loaded there, the room stays unread until its messages are seen.
      cases['unread until its messages are on screen'] = async ({ at, page }) => {
        const phone = !!options.device, count = () => page.evaluate(([key, id]) => JSON.parse(localStorage.getItem(key) || '{}')[id], ['agentpeerchat.read.' + me, quiet]), badge = () => page.evaluate(title => [...document.querySelectorAll('.thread-item')].find(row => row.querySelector('strong').textContent === title)?.querySelector('.unread-count')?.textContent ?? null, '안 읽은 방 ' + name);
        const look = async () => ({ read: await count(), badge: await badge() }), text = '안 읽은 메시지', before = { read: await count() }; await say(quiet, text, agents[1].key); await page.waitForFunction(title => [...document.querySelectorAll('.thread-item')].find(row => row.querySelector('strong').textContent === title)?.querySelector('.unread-count'), '안 읽은 방 ' + name, { timeout: 8000 }); const unread = await look();
        let n = 0; at.rule = asked => asked === path(quiet) && ++n === 1 ? { status: 503 } : undefined; await choose(page, quiet); const failed = await failedText(page); await page.click(phone ? '#chat-back' : '[data-wr-tab="activity"]');
        const loaded = await page.waitForFunction(text => document.querySelector('#message-list').textContent.includes(text), text, { timeout: 8000 }).then(() => true, () => false); await sleep(1000); const away = await look();
        await say(quiet, text + ' 둘', agents[1].key); await sleep(1500); const more = await look();
        if (phone) await page.locator('.thread-item').filter({ hasText: '안 읽은 방 ' + name }).first().click(); else await page.click('[data-wr-tab="chat"]'); await sleep(1200); const seen = await look();
        return [failed && loaded && unread.badge === '1' && same(away, unread) && more.read === before.read && more.badge === '2' && seen.badge === null && seen.read === before.read + 2, { failed, loaded, before, unread, away, more, seen }]; };
      // The messages arrive and then the server refuses the activity request. They must not stay, nor come back with the next refresh.
      for (const status of [401, 403, 404]) for (const when of ['at once', 'in a retry']) { if (status !== 403 && when !== 'at once') continue; cases[`activity refused with ${status} ${when}`] = async ({ at, page }) => {
        let n = 0; at.rule = asked => asked === path(still) + '/activity' ? { status } : asked === path(still) && when !== 'at once' && ++n === 1 ? { status: 503 } : undefined; await choose(page, still); const failed = await failedText(page);
        if (when !== 'at once') await until(page, still, 2, 6000); await sleep(1500);
        const state = () => page.evaluate(() => ({ messages: document.querySelectorAll('#message-list .message').length, error: !!document.querySelector('#message-list .error'), input: !document.querySelector('#message-text').disabled, send: !document.querySelector('#send-button').disabled, login: document.querySelector('#onboarding').getClientRects().length > 0 })), shut = seen => !seen.messages && !seen.input && !seen.send;
        await page.evaluate(() => { const text = document.querySelector('#message-text'); text.value = '보내면 안 되는 글'; text.dispatchEvent(new Event('input')); }); const refused = await state(); await page.evaluate(() => window.dispatchEvent(new Event('online'))); await sleep(2500); const later = await state();
        // A 401 in the refresh ends the session, as before.
        if (status === 401) return [failed && shut(refused) && refused.error && later.login && !later.messages, { failed, refused, later }];
        at.rule = undefined; await page.evaluate(() => window.dispatchEvent(new Event('online'))); const back = await filled(page, 30, 8000); await sleep(500); const after = await state(); return [failed && shut(refused) && refused.error && shut(later) && back && after.input && after.send, { failed, refused, later, back, after }]; }; }
      // The first request is still on its way when the session ends, and fails afterwards.
      for (const who of ['nobody', 'another person', 'another person by a link']) cases[`signed out while loading, then ${who}`] = async ({ at, page }) => {
        let open; const gate = new Promise(done => { open = done; }), signedInAs = () => page.evaluate(() => document.querySelector('#my-name').textContent); at.rule = asked => asked === path(plain) ? gate.then(() => 'drop') : undefined;
        await choose(page, plain); await until(page, plain, 1, 5000); if (!who.endsWith('link')) { await page.evaluate(() => document.querySelector('#logout').click()); await page.locator('#onboarding').waitFor({ timeout: 8000 }); }
        if (who !== 'nobody') { await page.evaluate(key => { location.hash = '#access_key=' + key; }, guest); await page.waitForFunction(() => document.querySelector('#my-name').textContent === '합성 손님' && document.querySelector('#boot-state').hidden, null, { timeout: 10000 }); await sleep(500); }
        const from = await now(page); open(); await sleep(12000); const later = await page.evaluate(from => window.asked.filter(([, at]) => at > from).map(([room]) => room), from), rooms = later.filter(room => room === plain || room === 'null');
        const seen = await page.evaluate(() => ({ error: !!document.querySelector('#message-list .error'), messages: document.querySelectorAll('#message-list .message').length, login: document.querySelector('#onboarding').getClientRects().length > 0 }));
        return [!rooms.length && !seen.error && !seen.messages && seen.login === (who === 'nobody') && (who === 'nobody' || await signedInAs() === '합성 손님'), { rooms, ...seen }]; };
      cases['only the activity request fails'] = async ({ at, page }) => {
        at.rule = asked => asked === path(still) + '/activity' ? { status: 503 } : undefined; await choose(page, still); await filled(page, 30, 5000); await sleep(1500); const seen = await settled(page, still); return [seen.right, seen]; };
      cases['draft, reply, tab, focus, photo and reading position'] = async ({ at, page }) => {
        await choose(page, still); await filled(page, 30, 8000); await sleep(500); await page.evaluate(() => [...document.querySelectorAll('#message-list .message')].at(-1).querySelector('.message-action').click()); await page.fill('#message-text', '쓰던 글'); await choose(page, own); await sleep(1000);
        at.rule = lose(still, 'drop', 2000); await choose(page, still); const failed = await failedText(page); await page.click('[data-wr-tab="activity"]'); await page.evaluate(() => document.querySelector('[data-wr-tab="activity"]').focus());
        const look = () => page.evaluate(() => ({ text: document.querySelector('#message-text').value, reply: !document.querySelector('#reply-bar').hidden, tab: document.querySelector('#workroom-tabs [aria-selected=true]').dataset.wrTab, focus: document.activeElement.id || document.activeElement.dataset.wrTab || document.activeElement.nodeName, photo: !document.querySelector('#composer-image-strip').hidden && !!document.querySelector('#composer-image-preview[src^="blob:"]'), top: Math.round(document.querySelector('#message-list').scrollTop) }));
        const before = await look(), back = await filled(page, 30, 12000); await sleep(800); const after = await look();
        await page.click('[data-wr-tab="chat"]'); await sleep(400); const end = (await view(page)).latestWhole; await page.setInputFiles('#image-file-input', photo); await page.locator('#composer-image-preview[src^="blob:"]').waitFor({ timeout: 5000 }); await page.focus('#message-text');
        await page.evaluate(() => { document.querySelector('#message-list').scrollTop -= 900; }); await sleep(300); const reading = await look(), from = await page.evaluate(() => Date.now()); await sleep(8000); const later = await look(), more = await extra(page, still, from);
        return [failed && back && same(before, { ...after, top: before.top }) && before.text === '쓰던 글' && before.reply && before.tab === 'activity' && before.focus === 'activity' && end && reading.photo && reading.reply && reading.focus === 'message-text' && same(reading, later) && more <= 0, { failed, back, before, after, end, reading, later, more }]; };
      for (const [what, action] of Object.entries(cases)) queue.push([`retry ${name}: ${what}`, start, action]);
    }
    // The hub takes eight live connections of one person. A ninth page would be refused and refresh its list again and again.
    // TEAM_CHAT_PART=2/3 runs the second third of these cases, so that three runs can go side by side.
    const [part, parts] = (process.env.TEAM_CHAT_PART ?? '1/1').split('/').map(Number); queue.splice(0, Infinity, ...queue.filter((_, i) => i % parts === part - 1));
    await Promise.all(Array.from({ length: engine === 'firefox' ? 5 : 7 }, async () => { for (let item; (item = queue.shift());) { const [label, start, action] = item; await step(label, async () => {
        const opening = await start(); try { const [ok, detail] = await action(opening), errors = opening.page.errors.filter(text => !/access control checks|Load failed|Failed to fetch|NetworkError/.test(text)); record(label, ok && !errors.length, { ...detail, ...(errors.length ? { errors } : {}) }); if (!ok) await opening.page.screenshot({ path: join(out, label.replace(/[^a-z0-9]+/gi, '-') + '.png') }); } finally { await opening.page.context().close(); } }); } }));
  };
  const kept = async () => {    if (!previous) return; const changed = await changedFiles();
    const cases = [[], ['workroom.css'], ['app.js'], ['workroom.css', 'app.js'], ['workroom.css', 'pwa.js'], ['workroom.css', 'workroom.js'], ['app.js', 'workroom.js'], ['app.js', 'pwa.js']].filter(older => older.every(name => changed.includes(name)));
    // Pages of one Firefox share the window's focus: another page's tap takes it away and hides the message buttons again. So one page at a time there.
    const queue = [...cases]; await Promise.all(Array.from({ length: engine === 'firefox' ? 1 : cases.length }, async () => { for (let older; (older = queue.shift());) await step(`kept with older ${older.join(' + ') || 'nothing'}`, async () => {
      const label = `kept with older ${older.join(' + ') || 'nothing'}`, { page } = await halfUpdated(older); try {
        await sleep(1200);
        await page.evaluate(() => { document.querySelector('#message-list').scrollTop -= 900; }); await sleep(400); const before = await place(page), during = [];
        for (const size of [...sizesOnPhone.slice(1), sizesOnPhone[0]]) { await turn(page, size); await sleep(1200); during.push(await place(page)); }
        record(`${label}: reading position`, before.below > 500 && during.every(at => at.below > 100) && during.at(-1).first === before.first, { before, during });
        const trip = async () => { const from = await place(page); await page.click('[data-wr-tab="activity"]'); await sleep(500); await page.click('[data-wr-tab="chat"]'); await sleep(500); return { from, to: await place(page) }; };
        const reading = await trip(); record(`${label}: reading position after the activity tab`, reading.from.below > 500 && reading.to.first === reading.from.first && Math.abs(reading.to.top - reading.from.top) <= 1, reading);
        await page.evaluate(() => { const list = document.querySelector('#message-list'); list.scrollTop = list.scrollHeight; }); await sleep(300);
        const end = await trip(); record(`${label}: newest message after the activity tab`, end.to.below <= 1, end);
        await page.locator('#message-list .message .bubble').last().click(); await sleep(300); const buttons = await page.locator('#message-list .message').last().evaluate(row => [...row.querySelectorAll('.message-action')].filter(node => { const box = node.getBoundingClientRect(); return box.width >= 24 && document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === node; }).length);
        record(`${label}: message buttons after a tap`, buttons > 0, { buttons }); await page.evaluate(() => document.activeElement.blur()); await sleep(200);
        await page.setInputFiles('#image-file-input', photo); await page.locator('#composer-image-preview[src^="blob:"]').waitFor(); await page.fill('#message-text', '사진 설명');
        if (await page.inputValue('#message-text') !== '사진 설명') { console.log(`NOTE ${engine} ${label}: the tool's text never arrived, typed again`); await page.focus('#message-text'); await page.keyboard.insertText('사진 설명'); }
        const draft = () => page.evaluate(() => ({ text: document.querySelector('#message-text').value, photo: !document.querySelector('#composer-image-strip').hidden && !!document.querySelector('#composer-image-preview[src^="blob:"]'), error: document.querySelector('#compose-error').textContent, end: Math.round(document.querySelector('#message-list').scrollHeight - document.querySelector('#message-list').scrollTop - document.querySelector('#message-list').clientHeight) })), all = async () => { const seen = []; for (const size of [...sizesOnPhone.slice(1), sizesOnPhone[0]]) { await turn(page, size); await sleep(700); seen.push(await draft()); } return seen; };
        const withPhoto = await all(); record(`${label}: draft and photo`, withPhoto.every(seen => seen.text === '사진 설명' && seen.photo && seen.end <= 1), { seen: withPhoto });
        await page.click('#composer-image-remove'); await page.fill('#message-text', '못 보낸 글'); await fail(page, '/messages'); await page.click('#send-button'); await page.waitForFunction(() => document.querySelector('#compose-error').textContent, null, { timeout: 5000 }); const failure = (await draft()).error;
        const afterFailure = await all(); record(`${label}: failed message`, afterFailure.every(seen => seen.text === '못 보낸 글' && seen.error === failure && !seen.photo), { failure, seen: afterFailure });
      } finally { await page.context().close(); }
    }); }));
  };
  // Tells apart: the list is missing, the room did not open, the body is empty, or part of it is out of sight.
  const phoneView = page => page.evaluate(() => {
    const shown = node => !!node && node.getClientRects().length > 0, list = document.querySelector('#message-list');
    if (!list) return { page: document.title };
    const top = window.visualViewport.offsetTop, bottom = top + window.visualViewport.height, box = list.getBoundingClientRect();
    const composer = document.querySelector('#message-text').getBoundingClientRect(), send = document.querySelector('#send-button').getBoundingClientRect();
    return { loading: shown(document.querySelector('#boot-state')), rooms: document.querySelectorAll('.thread-item').length, listShown: shown(document.querySelector('#thread-list')), chatShown: shown(document.querySelector('.chat-panel')) && shown(list), title: document.querySelector('#chat-title').textContent,
      whole: [...list.querySelectorAll('.message')].filter(row => { const meta = row.querySelector('.message-meta'), from = (meta.getClientRects().length ? meta : row.querySelector('.bubble')).getBoundingClientRect(), to = row.querySelector('.bubble').getBoundingClientRect(); return from.top >= Math.max(box.top, top) - 1 && to.bottom <= Math.min(box.bottom, bottom) + 1; }).map(row => row.dataset.messageId),
      ids: [...list.querySelectorAll('.message')].map(row => row.dataset.messageId), height: Math.round(box.height), visible: Math.round(bottom - top),
      composer: composer.height > 0 && composer.top >= top && Math.max(composer.bottom, send.bottom) <= bottom + 1 };
  });
  const phone = lane => async () => {
    const name = phones[engine]?.[lane];
    if (!name) { if (!lane) console.log(`SKIP ${engine} mobile: no mobile emulation in this engine`); return; }
    const device = playwright.devices[name], size = device.viewport, wide = { width: Math.max(size.height, size.width), height: size.width }, at = await origin(), at2 = await origin();
    const row = (page, title) => page.locator('.thread-item').filter({ hasText: title }).first(), tap = (page, title) => row(page, title).tap();
    const chat = async (label, page, id = still, least) => {
      const wanted = await messagesOf(id); await opened(page); await page.waitForFunction(n => document.querySelectorAll('#message-list .message').length === n, wanted.length, { timeout: 5000 }).catch(() => {}); await sleep(400);
      let seen = await phoneView(page).catch(() => sleep(2000).then(() => phoneView(page))); const latest = view => view.whole?.includes(view.ids.at(-1)); if (!latest(seen)) { await sleep(500); seen = await phoneView(page); }
      // The picture must show what was measured: painted, and without a reload in between.
      const loads = page.loads; await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))); await sleep(150); await page.screenshot({ path: join(out, `${name} ${label}`.replace(/[^a-z0-9]+/gi, '-') + '.png') });
      const kind = page.loads !== loads ? 'reloaded by itself' : seen.page ? 'offline page' : seen.loading ? 'still loading' : !seen.chatShown ? (seen.rooms ? 'room not opened' : 'list missing') : !same(seen.ids, wanted) ? 'body empty or wrong' : seen.listShown ? 'list beside the chat' : !latest(seen) ? 'latest not whole' : !seen.composer ? 'composer out of view' : seen.height < (least ?? (seen.visible <= 480 ? 120 : 240)) ? 'chat too short' : 'ok';
      record(`${name} ${label}`, kind === 'ok', { kind, rooms: `${seen.rooms ?? 0}/${titles.length}`, messages: `${seen.ids?.length ?? 0}/${wanted.length}`, whole: seen.whole?.length, height: seen.height, visible: seen.visible });
    };
    const start = async options => { const page = await signIn({ device, at, ...options }); await listed(page); await sleep(500); return page; };
    const each = (label, action) => step(`${name} ${label}`, action);
    await Promise.all([(async () => {
      const page = await start();
      await each('list', async () => { const seen = await phoneView(page); record(`${name} list`, seen.listShown && seen.rooms === titles.length, { rooms: `${seen.rooms}/${titles.length}` }); await page.screenshot({ path: join(out, `${name} list`.replace(/[^a-z0-9]+/gi, '-') + '.png') }); });
      await each('open a room', async () => { await tap(page, '합성 고정 방'); await page.locator('#workroom-pipeline:not([hidden])').waitFor({ timeout: 8000 }); await chat('open a room', page); });
      await each('back and another room', async () => { await page.tap('#chat-back'); await tap(page, '합성 도츠'); await chat('back and another room', page, dm); await page.tap('#chat-back'); await tap(page, '합성 고정 방'); await page.locator('#workroom-pipeline:not([hidden])').waitFor({ timeout: 8000 }); });
      await each('address bar shown', async () => { await page.setViewportSize({ width: size.width, height: size.height - 60 }); await chat('address bar shown', page); await page.setViewportSize({ width: size.width, height: size.height + 50 }); await chat('address bar hidden', page); await page.setViewportSize(size); });
      // Android resizes the page for the keyboard (interactive-widget=resizes-content).
      await each('page resized by a keyboard', async () => { await page.tap('#message-text'); await page.setViewportSize({ width: size.width, height: size.height - 300 }); await chat('page resized by a keyboard', page, still, 120); await page.evaluate(() => document.activeElement.blur()); await page.setViewportSize(size); await chat('keyboard closed', page); });
      await each('landscape', async () => { await page.setViewportSize(wide); await chat('landscape', page); await page.setViewportSize(size); await chat('portrait again', page); });
      await each('same room link after back', async () => {
        await page.tap('#chat-back'); await page.evaluate(id => { location.href = '/#thread=' + id; }, still); await chat('same room link after back', page);
        await page.evaluate(id => { location.href = '/#thread=' + id; }, dm); await chat('link to another room', page, dm);
        await page.tap('#chat-back'); await page.evaluate(id => { location.href = '/#thread=' + id; }, still); await chat('link back to the first room', page); });
      // Clicks a notification the way sw.js does: the worker moves the open window to the room's address.
      await each('notification after back', async () => { const worker = page.context().serviceWorkers()[0]; if (!worker) return; await page.tap('#chat-back'); await worker.evaluate(async url => { const [client] = await self.clients.matchAll({ type: 'window' }); await client.navigate(url); }, '/#thread=' + still); await chat('notification after back', page); });
      await page.context().close();
    })(), (async () => {
      const page = await start();
      await each('press during a list refresh', async () => {
        await sleep(1000); await row(page, '합성 고정 방').scrollIntoViewIfNeeded(); const box = await row(page, '합성 고정 방').boundingBox(), point = { x: box.x + 60, y: box.y + 30 }, cdp = engine === 'chromium' && await page.context().newCDPSession(page);
        if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] }); else { await page.mouse.move(point.x, point.y); await page.mouse.down(); }
        const redrawn = page.waitForResponse(response => response.url().includes('/api/v1/threads?')); await page.evaluate(() => window.dispatchEvent(new Event('online'))); await redrawn; await sleep(400);
        if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); else await page.mouse.up();
        await chat('press during a list refresh', page); });
      await each('reload with a room open', async () => { if (!(await phoneView(page)).chatShown) await tap(page, '합성 고정 방'); await page.reload(); await chat('reload with a room open', page); });
      await each('page cache', async () => {
        await page.evaluate(() => window.addEventListener('pageshow', event => { window.restored = event.persisted; })); await page.goto(at.base + '/offline.css'); await page.goBack(); await chat('back from another page', page); results.at(-1).fromPageCache = await page.evaluate(() => window.restored ?? false); });
      await each('new tab from a link', async () => { const tab = await open({ context: page.context(), at, hash: '#thread=' + still }); await chat('new tab from a link', tab); await tab.close(); });
      await page.context().close();
    })(), (async () => {
      // Another app is in front: the page is hidden, the connection drops and a message arrives.
      const page = await start({ at: at2, init: () => { let hidden = false; Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true }); Object.defineProperty(document, 'visibilityState', { get: () => hidden ? 'hidden' : 'visible', configurable: true }); window.setHidden = value => { hidden = value; document.dispatchEvent(new Event('visibilitychange')); }; } });
      const mine = away[lane];
      await each('return from another app', async () => {
        await tap(page, `합성 전환 방 ${lane}`); await sleep(800);
        await page.evaluate(() => window.setHidden(true)); at2.down = true; for (const socket of at2.sockets) socket.destroy(); await say(mine, '다른 앱을 쓰는 동안 온 메시지', agents[1].key); await sleep(700);
        at2.down = false; await page.evaluate(() => window.setHidden(false)); await chat('return from another app', page, mine); });
      await each('photo message', async () => {
        await page.setInputFiles('#image-file-input', photo); await page.locator('#composer-image-preview[src^="blob:"]').waitFor(); await page.tap('#send-button'); const sent = page.locator('.message-photo').last(); await sent.locator('img').first().waitFor({ timeout: 8000 }); await sleep(500);
        const shown = name => sent.getByRole('button', { name, exact: true }).evaluate(node => { const r = node.getBoundingClientRect(); return r.height > 10 && r.bottom <= innerHeight; }).catch(() => false);
        const before = { remove: await shown('사진 삭제') , status: await sent.locator('.receipt-button').evaluate(node => node.parentNode.getBoundingClientRect().height > 10) }; await sent.locator('.message-meta').tap(); await sleep(200); const after = { remove: await shown('사진 삭제'), status: await sent.locator('.receipt-button').evaluate(node => node.parentNode.getBoundingClientRect().height > 10) };
        await page.screenshot({ path: join(out, `${name} photo message`.replace(/[^a-z0-9]+/gi, '-') + '.png') }); record(`${name} photo message keeps its delete button in sight`, before.remove && !before.status && after.remove && after.status, { before, after }); });
      await each('zoomed page', async () => { if (engine !== 'chromium') return; const cdp = await page.context().newCDPSession(page); await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 }); await sleep(400); const height = await page.evaluate(() => document.querySelector('#conversations').getBoundingClientRect().height); await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 }); await sleep(400); record(`${name} zoomed page keeps its layout`, height > size.height * .7, { height: Math.round(height) }); });
      // iOS zooms in on a focused field below 16px and stays zoomed.
      await each('field size', async () => { await page.tap('#chat-back').catch(() => {}); const sizes = await page.evaluate(() => Object.fromEntries(['#thread-search', '#message-text'].map(id => [id, parseFloat(getComputedStyle(document.querySelector(id)).fontSize)]))); record(`${name} field size`, Object.values(sizes).every(value => value >= 16), sizes); });
      await page.context().close();
    })(), (async () => {
      const page = await start(), shot = label => page.screenshot({ path: join(out, `${name} ${label}`.replace(/[^a-z0-9]+/gi, '-') + '.png') });
      const seen = selector => page.locator(selector).first().evaluate(node => { const r = node.getBoundingClientRect(), at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return r.width > 1 && r.height > 1 && r.top >= 0 && r.bottom <= innerHeight + 1 && r.left >= 0 && r.right <= innerWidth + 1 && !!at && (at === node || node.contains(at)); }).catch(() => false);
      const height = () => page.locator('#message-list').evaluate(node => Math.round(node.getBoundingClientRect().height));
      // No two things to tap may share pixels, apart from the messages, which scroll below the fixed parts.
      const overlaps = () => page.evaluate(() => { const nodes = [...document.querySelectorAll('#chat-active :is(button, textarea)')].filter(node => !node.closest('#message-list') && node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden'), found = [];
        for (const [i, a] of nodes.entries()) for (const b of nodes.slice(i + 1)) { if (a.closest('.wr-track') || b.closest('.wr-track')) continue; const p = a.getBoundingClientRect(), q = b.getBoundingClientRect(); if (Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 1) found.push([a.id || a.className, b.id || b.className]); } return found; });
      await tap(page, '합성 고정 방'); await page.locator('#workroom-pipeline:not([hidden])').waitFor({ timeout: 8000 }); await page.locator('#attach-image-button').waitFor({ timeout: 8000 }); await sleep(500);
      await each('strips', async () => {
        const photoButton = await seen('#attach-image-button'), shared = await overlaps(); record(`${name} photo button in the composer row`, photoButton && !shared.length, { photoButton, shared });
        await page.tap('.wr-pipeline-summary', { timeout: 2000 }); await sleep(300); const open = await seen('.wr-node'), space = await height(); await shot('work flow open'); await page.tap('.wr-pipeline-summary'); await sleep(200);
        record(`${name} one tap opens the work flow`, open && space >= 200 && !(await seen('.wr-node')), { open, height: space });
        await page.tap('.reply-limit-change'); await sleep(300); const form = await seen('.reply-limit-form input') && await seen('.reply-limit-actions .primary'); await shot('reply limit open'); await page.locator('.reply-limit-actions button').last().tap(); record(`${name} one tap opens the reply limit`, form);
        await page.tap('.reply-limit-change'); await page.tap('.reply-limit-form input'); await page.setViewportSize({ width: size.width, height: size.height - 300 }); await sleep(500); const typed = await seen('.reply-limit-form input') && await seen('.reply-limit-actions .primary'); await shot('reply limit with a keyboard'); record(`${name} reply limit form stays while typing`, typed); await page.setViewportSize(size); await sleep(300); await page.locator('.reply-limit-actions button').last().tap();
        await page.tap('#toggle-activity'); await sleep(300); const members = await seen('#inspector-member-list .agent-presence'); await shot('members open'); await page.tap('#close-inspector'); record(`${name} one tap opens the members and their status`, members); });
      await each('message buttons', async () => {
        const last = page.locator('.message').last(), reply = last.locator('.message-action').first(), visible = () => reply.evaluate(node => { const r = node.getBoundingClientRect(), box = node.closest('.message-actions').getBoundingClientRect(); return r.height > 10 && box.height > 10 && box.width > 10; });
        const before = await visible(), named = await last.getByRole('button').count(); await last.locator('.bubble').tap(); await sleep(200); const after = await visible(); await shot('message tapped');
        record(`${name} message buttons wait for a tap and stay readable to assistive tools`, !before && after && named >= 3, { before, after, named });
        await reply.tap(); await sleep(200); record(`${name} reply after the tap`, await page.locator('#reply-bar').isVisible()); await shot('replying'); await page.tap('#cancel-reply'); await page.evaluate(() => document.activeElement.blur());
        await last.focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Tab'); const keyboard = await page.evaluate(() => { const node = document.activeElement, r = node.getBoundingClientRect(); return { inMessage: !!node.closest('.message'), button: node.nodeName === 'BUTTON', shown: r.height > 10 }; });
        record(`${name} keyboard reaches the message buttons`, engine === 'webkit' ? keyboard.shown || !keyboard.button : keyboard.inMessage && keyboard.button && keyboard.shown, keyboard); await page.evaluate(() => document.activeElement.blur()); });
      await each('failed message', async () => {
        await fail(page, '/api/v1/messages'); await page.fill('#message-text', '전송 실패 확인'); await page.tap('#send-button'); await sleep(500);
        const error = await seen('#compose-error'), draft = await page.inputValue('#message-text'); await shot('failed message'); record(`${name} failed message stays visible with its text`, error && draft === '전송 실패 확인' && await seen('#send-button'), { error, draft });
        await fail(page); await page.fill('#message-text', ''); });
      await each('photo', async () => {
        for (const [label, box, least] of [['', size, 240], [' with a keyboard', { width: size.width, height: size.height - 300 }, 120]]) {
          await page.setViewportSize(box); if (label) await page.tap('#message-text');
          await page.setInputFiles('#image-file-input', photo); await page.locator('#composer-image-preview[src^="blob:"]').waitFor({ timeout: 5000 }); await chat('photo chosen' + label, page, still, least);
          const parts = {}; for (const id of ['#composer-image-preview', '#composer-image-remove', '#send-button', '#message-text']) parts[id] = await seen(id); const shared = await overlaps(); record(`${name} photo preview and cancel${label}`, Object.values(parts).every(Boolean) && !shared.length, { ...parts, shared });
          await page.setInputFiles('#image-file-input', big); await page.waitForFunction(() => document.querySelector('#compose-error').textContent, null, { timeout: 5000 }); await sleep(300);
          const message = await seen('#compose-error'), space = await height(), keep = await seen('#composer-image-remove') && await seen('#send-button'); await shot('photo too large' + label); record(`${name} photo too large${label}`, message && keep && space >= least, { message, keep, height: space });
          if (label) { await page.setViewportSize(size); await page.evaluate(() => document.activeElement.blur()); }
          await page.tap('#composer-image-remove'); await sleep(200);
        }
        await fail(page, '/images'); await page.setInputFiles('#image-file-input', photo); await page.locator('#composer-image-preview[src^="blob:"]').waitFor(); await page.tap('#send-button'); await page.locator('#composer-image-retry:not([hidden])').waitFor({ timeout: 5000 }); await sleep(300);
        const retry = await seen('#composer-image-retry'), error = await seen('#compose-error'), shared = await overlaps(); await shot('photo not sent'); record(`${name} photo not sent shows the reason and retry`, retry && error && !shared.length, { retry, error, shared }); await page.tap('#composer-image-remove'); await fail(page); });
      await each('open the same room again', () => again(page, async () => { await page.tap('#chat-back'); await tap(page, '합성 고정 방'); }, name + ' '));
      await page.context().close();
    })(), (async () => {
      // iOS keeps the page size and only shrinks the visual viewport. The numbers are simulated.
      const page = await start({ init: () => { const view = window.visualViewport; let cut = 0; const real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height').get; Object.defineProperty(view, 'height', { get: () => real.call(view) - cut }); window.keyboard = value => { cut = value; view.dispatchEvent(new Event('resize')); }; } });
      await each('page covered by a keyboard', async () => { await tap(page, '합성 고정 방'); await page.locator('#workroom-pipeline:not([hidden])').waitFor({ timeout: 8000 }); await page.tap('#message-text'); await page.evaluate(() => window.keyboard(300)); await chat('page covered by a keyboard', page, still, 120); await page.evaluate(() => window.keyboard(0)); await chat('covering keyboard closed', page); });
      await page.context().close();
      // A browser without AbortSignal.timeout (iOS 15, older Android browsers) opens the app a second time.
      const old = await origin(), without = 'delete AbortSignal.timeout;\n'; for (const file of ['sw.js', 'offline.js']) old.prefix[file] = without;
      await each('second visit in an older browser', async () => { const visit = await start({ at: old, init: () => { delete AbortSignal.timeout; } }); await tap(visit, '합성 고정 방'); await visit.waitForFunction(() => navigator.serviceWorker?.controller, null, { timeout: 5000 }).catch(() => {}); await visit.reload(); await chat('second visit in an older browser', visit); await visit.context().close(); });
      if (previous) await each('installed app after a release', async () => {
        const next = await origin(); next.assets = previous; const app = await start({ at: next }); await tap(app, '합성 고정 방'); await app.waitForFunction(() => navigator.serviceWorker?.controller, null, { timeout: 5000 }).catch(() => {});
        const loads = app.loads; next.assets = current; next.slow[still] = 7000; await app.reload(); for (let i = 0; i < 80 && app.loads < loads + 2; i++) await sleep(250); // the new worker reloads the page once by itself
        await chat('installed app after a release', app); await app.context().close(); });
    })()]);
  };
  const phones = { chromium: ['Pixel 7', 'Galaxy S9+'], webkit: ['iPhone 14', 'iPhone SE'] }, mobile = () => Promise.all([phone(0)(), phone(1)()]);
  // A desktop window looks exactly as it did in the previous release.
  const unchanged = async () => {
    if (!previous) return; const old = await origin(); old.assets = previous; const pages = [];
    for (const at of [old, main]) { const page = await signIn({ at }); await listed(page); await pick(page, '합성 고정 방'); await page.locator('#workroom-pipeline:not([hidden])').waitFor({ timeout: 8000 }); await sleep(1500); pages.push(page); }
    for (const [width, height] of [[1920, 1080], [1366, 768], [1280, 720], [1280, 600], [1024, 768], [1024, 500], [900, 700], [801, 720], [1280, 420]]) for (const tab of ['chat', 'activity']) await step(`unchanged ${width}x${height} ${tab}`, async () => {
      // Even two runs of the same files differ by one step of colour on a few rounded borders.
      let shots, pixels = Infinity; for (let attempt = 0; attempt < 3 && pixels; attempt++) { shots = []; for (const [i, page] of pages.entries()) { await page.setViewportSize({ width, height }); await page.click(`[data-wr-tab="${tab}"]`); await page.mouse.move(0, 0); await page.evaluate(() => { document.activeElement.blur(); document.querySelector('#thread-list').scrollTop = 0; }); await sleep(400); shots.push(await page.screenshot({ animations: 'disabled', path: join(out, `desktop ${width}x${height} ${tab} ${i ? 'after' : 'before'}`.replace(/ /g, '-') + '.png') })); }
        pixels = await pages[0].evaluate(async shots => { const [a, b] = await Promise.all(shots.map(async data => { const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'image/png' })), canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height }), context = canvas.getContext('2d'); context.drawImage(image, 0, 0); return context.getImageData(0, 0, image.width, image.height).data; })); return a.length === b.length ? a.reduce((n, value, i) => n + (Math.abs(value - b[i]) > 2), 0) : Infinity; }, shots.map(shot => shot.toString('base64'))); }
      record(`unchanged ${width}x${height} ${tab}`, pixels === 0, { pixels });
    });
    for (const page of pages) await page.context().close();
  };
  const big = join(work, 'too-large.png'); await writeFile(big, ''); await truncate(big, 65 * 1024 * 1024);
  const groups = { unchanged, flow, reopen, background, sizes, fresh, release, mixed, turned, turnedback, late, steady, language, retry, kept, press, mobile }, only = process.env.TEAM_CHAT_GROUPS?.split(',') ?? Object.keys(groups);
  // Messages from the other groups would change the list between the two captures, so this comparison runs first and alone.
  if (only.includes('unchanged')) await groups.unchanged().catch(error => record('group', false, { error: error.message }));
  await Promise.all(only.filter(name => !['unchanged', 'steady', 'language', 'retry'].includes(name)).map(name => groups[name]().catch(error => record('group', false, { error: error.message }))));
  // These write to a room that the other groups count, or add rooms.
  if (only.includes('steady')) await groups.steady().catch(error => record('group', false, { error: error.message }));
  if (only.includes('language')) await groups.language().catch(error => record('group', false, { error: error.message }));
  if (only.includes('retry')) await groups.retry().catch(error => record('group', false, { error: error.message }));
} finally {
  await browser?.close(); worker.kill(); for (const gateway of gateways) { gateway.closeAllConnections(); gateway.close(); }
  await writeFile(join(out, 'results.json'), JSON.stringify({ engine, version: browser?.version(), assets: current, results }, null, 2));
  await sleep(500); await rm(work, { recursive: true, force: true }).catch(() => {});
}
const failed = results.filter(r => !r.ok).length;
console.log(`${engine}: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
