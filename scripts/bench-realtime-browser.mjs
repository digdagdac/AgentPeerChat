// Item 105 realtime bench: a real Chromium tab against a local Miniflare Worker with a
// metered D1 (rows_read summed per request, Worker and Durable Object alike). Local
// only; never touches a deployed hub. Usage:
//   node scripts/bench-realtime-browser.mjs --root=. --label=current --out=result.json
//     [--scenarios=load,burst,switch,background,reconnect,slowagent,revoke,idle,push,fallback]
// --root may point at an older checkout to measure its baseline with the same load.
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { chromium } from 'playwright';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, extname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.join('=') || '1']; }));
const root = resolve(args.root ?? '.'), label = args.label ?? 'current';
const scenarios = (args.scenarios ?? 'load,burst,switch,background,reconnect,slowagent,revoke,idle').split(',');
const loadMessages = Number(args.messages ?? 60), loadGap = Number(args.gap ?? 1500);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const src = p => JSON.stringify(join(root, p).replaceAll('\\', '/'));

// Test-only entry: meters D1 and can delay Agent hub notifications. Not shipped.
const entry = `
import worker from ${src('src/index.ts')};
import { MailboxHub as Hub } from ${src('src/mailbox-hub.ts')};
const meter = globalThis.__benchMeter ??= { rows: 0, written: 0, queries: 0, requests: {}, agentDelay: 0 };
const count = m => { meter.queries++; meter.rows += m?.rows_read ?? 0; meter.written += m?.rows_written ?? 0; };
class S { constructor(s) { this.s = s; }
  bind(...a) { return new S(this.s.bind(...a)); }
  async all() { const r = await this.s.all(); count(r.meta); return r; }
  async run() { const r = await this.s.run(); count(r.meta); return r; }
  async first(c) { const r = await this.s.all(); count(r.meta); const row = r.results[0] ?? null; return c === undefined ? row : row ? row[c] ?? null : null; } }
const metered = db => ({ prepare: q => new S(db.prepare(q)), batch: async list => { const r = await db.batch(list.map(s => s.s)); for (const x of r) count(x.meta); return r; }, exec: q => db.exec(q) });
const wrap = env => ({ ...env, DB: metered(env.DB) });
export class MailboxHub extends Hub {
  constructor(ctx, env) { super(ctx, wrap(env)); }
  async fetch(request) {
    if (meter.agentDelay && new URL(request.url).pathname === '/notify' && request.headers.get('X-Agent')) await new Promise(r => setTimeout(r, meter.agentDelay));
    return super.fetch(request);
  }
}
export default { async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/__bench/meter') { const value = JSON.stringify(meter); if (url.searchParams.has('reset')) Object.assign(meter, { rows: 0, written: 0, queries: 0, requests: {} }); return new Response(value); }
  if (url.pathname === '/__bench/delay') { meter.agentDelay = Number(url.searchParams.get('ms')); return new Response('ok'); }
  if (url.pathname.startsWith('/api/')) { const key = request.method + ' ' + url.pathname.replace(/(thr|msg|agt|own|hum)_[A-Za-z0-9_]+/g, '$1_*'); meter.requests[key] = (meter.requests[key] ?? 0) + 1; }
  return worker.fetch(request, wrap(env), ctx);
} };`;
const bundle = await build({ stdin: { contents: entry, resolveDir: root, loader: 'js' }, bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false, logLevel: 'error' });
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.md': 'text/markdown' };
async function assets(request) {
  let path = decodeURIComponent(new URL(request.url).pathname); if (path.endsWith('/')) path += 'index.html';
  try { return new Response(await readFile(join(root, 'public', path)), { headers: { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' } }); }
  catch { return new Response('Not found', { status: 404 }); }
}
const mf = new Miniflare(convertV4MiniflareOptions({ host: '127.0.0.1', port: 0, workers: [{ name: 'bench', modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-10-02',
  d1Databases: { DB: 'bench-' + randomUUID() }, durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
  bindings: { SETUP_SECRET: 'realtime-bench-private-fixture', REALTIME_TIMING: '1',
    ...(args.sentCounts ? { SENT_COUNTS_SOURCE: args.sentCounts } : {}) }, serviceBindings: { ASSETS: assets } }] }));
const base = (await mf.ready).origin;
const db = await mf.getD1Database('DB');
for (const f of (await readdir(join(root, 'migrations'))).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile(join(root, 'migrations', f), 'utf8')).replaceAll('\n', ' '));

async function call(path, { key, body, method = body ? 'POST' : 'GET', headers = {} } = {}) {
  const r = await fetch(base + '/api/v1' + path, { method, headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const value = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`${path} ${r.status} ${JSON.stringify(value)}`); return value;
}
const meter = async (reset = false) => JSON.parse(await (await fetch(base + '/__bench/meter' + (reset ? '?reset' : ''))).text());
const owner = (await call('/setup', { body: { name: 'Owner', setup_secret: 'realtime-bench-private-fixture' } })).access_key;
const agents = []; for (const name of ['Grok', 'Muse', 'Dots', 'Pickle']) agents.push(await call('/agents', { key: owner, body: { name } }));
const [grok, muse, dots, pickle] = agents.map(a => ({ id: a.principal.id, key: a.token.token }));
// Rooms: the open group, a second group and an owner direct chat.
const open = (await call('/threads', { key: owner, body: { title: 'Open room', members: [grok.id, muse.id] } })).thread.id;
const other = (await call('/threads', { key: owner, body: { title: 'Other room', members: [dots.id, pickle.id] } })).thread.id;
const dm = (await call('/threads', { key: owner, body: { kind: 'direct', members: [grok.id] } })).thread.id;
let sent = 0;
async function send(agent, thread) { const token = `probe-${label}-${++sent}x`; const t0 = Date.now(); const r = await call('/messages', { key: agent.key, body: { thread_id: thread, type: 'text', content: token } }); return { token, seq: r.message.seq, thread, sent_at: t0, response_at: Date.now() }; }
for (let i = 0; i < 6; i++) { await send(grok, open); await send(dots, other); await send(grok, dm); }

const browser = await chromium.launch({ channel: args.channel ?? 'chrome', headless: true });
const context = await browser.newContext({ baseURL: base });
const cookie = (await fetch(base + '/api/v1/session', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ access_key: owner }) })).headers.get('set-cookie').split(';')[0].split('=');
await context.addCookies([{ name: cookie[0], value: cookie.slice(1).join('='), url: base }]);
// Observe when each probe token first renders, and keep socket handles for reconnects.
await context.addInitScript(() => {
  const Native = WebSocket; window.__sockets = [];
  window.__pongs = 0;
  window.WebSocket = class extends Native { constructor(...a) {
    if (sessionStorage.getItem('block-sockets')) throw new Error('blocked');
    super(...a); window.__sockets.push(this);
    this.addEventListener('message', event => { if (event.data === 'pong') window.__pongs++; });
  }
    set onmessage(handler) {
      super.onmessage = event => {
        if (!window.__dropHints || !event.data.includes('mailbox_changed')) handler(event);
      };
    }
  };
  window.__seen = {};
  const scan = () => { for (const [where, selector] of [['open', '#message-list'], ['list', '#thread-list']]) { const node = document.querySelector(selector); if (!node) continue;
    for (const match of node.textContent.matchAll(/probe-[A-Za-z0-9-]+?-\d+x/g)) { const key = where + ':' + match[0]; if (!(key in window.__seen)) window.__seen[key] = performance.timeOrigin + performance.now(); } } };
  new MutationObserver(scan).observe(document, { subtree: true, childList: true, characterData: true });
});
let page = await context.newPage();
await page.goto(base + '/#thread=' + encodeURIComponent(open));
await page.waitForSelector('#message-list [data-message-id]', { timeout: 20000 });
await sleep(1500);
const results = { label, root, scenarios: {} };
const save = async () => { if (args.out) await writeFile(args.out, JSON.stringify(results, null, 1)); };
const seen = () => page.evaluate(() => window.__seen);
async function waitSeen(key, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { const s = await seen(); if (s[key]) return s[key]; await sleep(50); } return null; }
const pct = (list, p) => { const s = [...list].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)] : null; };
async function domIds() { return page.evaluate(() => [...document.querySelectorAll('#message-list [data-message-id]')].map(n => n.dataset.messageId)); }
async function checkOpenRoom(name) {
  const api = []; let after = 0; for (;;) { const r = await call(`/threads/${open}?after=${after}&limit=100`, { key: owner }); api.push(...r.items.map(m => m.id)); if (!r.has_more) break; after = r.next_cursor; }
  const dom = await domIds();
  return { scenario: name, api: api.length, dom: dom.length, duplicates: dom.length - new Set(dom).size, missing: api.filter(id => !dom.includes(id)).length, in_order: JSON.stringify(dom) === JSON.stringify(api.slice(-dom.length)) };
}
async function steady(name, count, gap) {
  await meter(true); const probes = [];
  for (let i = 0; i < count; i++) {
    const target = i % 3 === 0 ? other : i % 3 === 1 ? open : dm;
    probes.push(await send(target === other ? dots : grok, target)); await sleep(gap);
  }
  await sleep(4000);
  const s = await seen(), m = await meter();
  const lat = probes.map(p => { const at = s[(p.thread === open ? 'open:' : 'list:') + p.token]; return at ? { ...p, render_ms: Math.round(at - p.sent_at) } : { ...p, render_ms: null }; });
  const openLat = lat.filter(p => p.thread === open).map(p => p.render_ms).filter(v => v !== null), listLat = lat.filter(p => p.thread !== open).map(p => p.render_ms).filter(v => v !== null);
  const timing = await page.evaluate(seqs => (window.__apcRealtimeTiming ?? []).filter(row => seqs.includes(row.seq)), probes.map(p => p.seq));
  const stage = timing.filter(r => r.render_at && r.commit_at).map(r => ({ do: r.do_at - r.commit_at, frame: r.frame_at - r.commit_at, response: r.response_at - r.commit_at, render: r.render_at - r.commit_at }));
  return { messages: count, gap_ms: gap, rendered: lat.filter(p => p.render_ms !== null).length,
    open_room_send_to_render_ms: { p50: pct(openLat, 50), p95: pct(openLat, 95), max: Math.max(...openLat) },
    other_room_send_to_list_ms: { p50: pct(listLat, 50), p95: pct(listLat, 95), max: Math.max(...listLat) },
    instrumented_commit_to_render_ms: stage.length ? { n: stage.length, p50: pct(stage.map(s => s.render), 50), p95: pct(stage.map(s => s.render), 95), do_p50: pct(stage.map(s => s.do), 50), frame_p50: pct(stage.map(s => s.frame), 50), response_p50: pct(stage.map(s => s.response), 50) } : null,
    d1: { rows_read: m.rows, rows_written: m.written, queries: m.queries }, requests: m.requests };
}
try {
  if (scenarios.includes('load')) {
    results.scenarios.load = await steady('load', loadMessages, loadGap);
    await save();
  }
  if (scenarios.includes('burst')) {
    const probes = []; for (let i = 0; i < 12; i++) probes.push(send(i % 2 ? muse : grok, open)); await Promise.all(probes); await sleep(4000);
    results.scenarios.burst = await checkOpenRoom('burst'); await save();
  }
  if (scenarios.includes('switch')) {
    await page.click(`.thread-item:has-text("Other room")`); await sleep(300);
    for (let i = 0; i < 4; i++) await send(grok, open);
    await page.click(`.thread-item:has-text("Open room")`); await sleep(300);
    for (let i = 0; i < 3; i++) await send(muse, open); await sleep(4000);
    results.scenarios.switch = await checkOpenRoom('switch'); await save();
  }
  if (scenarios.includes('background')) {
    const cdp = await context.newCDPSession(page);
    await page.evaluate(() => { window.__dropHints = true; });
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
    const probes = []; for (let i = 0; i < 5; i++) probes.push(await send(grok, open));
    await sleep(1000); await cdp.send('Page.setWebLifecycleState', { state: 'active' });
    const lost = !(await seen())['open:' + probes.at(-1).token];
    await page.evaluate(() => {
      window.__dropHints = false;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const last = await waitSeen('open:' + probes.at(-1).token, 20000);
    results.scenarios.background = { ...await checkOpenRoom('background'), dropped_before_resume: lost,
      resumed_ms: last ? Math.round(last - probes.at(-1).sent_at) : null }; await save();
  }
  if (scenarios.includes('reconnect')) {
    await page.evaluate(() => window.__sockets.at(-1).close());
    const probes = []; for (let i = 0; i < 3; i++) probes.push(await send(muse, open));
    const last = await waitSeen('open:' + probes.at(-1).token, 20000);
    await sleep(2000);
    results.scenarios.reconnect = { ...await checkOpenRoom('reconnect'), recovered_ms: last ? Math.round(last - probes.at(-1).sent_at) : null, sockets: await page.evaluate(() => window.__sockets.length) }; await save();
  }
  if (scenarios.includes('slowagent')) {
    await fetch(base + '/__bench/delay?ms=5000');
    // Every Agent hub /notify now takes 5 s; the browser hint must not wait for it.
    const probes = []; for (let i = 0; i < 4; i++) { probes.push(send(grok, open)); await sleep(700); }
    const done = await Promise.all(probes); await sleep(1500);
    const s = await seen(); const lat = done.map(p => s['open:' + p.token] ? Math.round(s['open:' + p.token] - p.sent_at) : null);
    await fetch(base + '/__bench/delay?ms=0');
    results.scenarios.slowagent = { agent_hub_delay_ms: 5000, send_to_render_ms: lat, post_response_ms: done.map(p => p.response_at - p.sent_at), ...await checkOpenRoom('slowagent') }; await save();
  }
  if (scenarios.includes('idle')) {
    await sleep(3000); await meter(true);
    const pongs = await page.evaluate(() => window.__pongs);
    await sleep(Number(args.idle ?? 65000));
    const m = await meter();
    results.scenarios.idle = { idle_ms: Number(args.idle ?? 65000), pongs: await page.evaluate(() => window.__pongs) - pongs, d1_rows_read: m.rows, d1_queries: m.queries, requests: m.requests }; await save();
  }
  if (scenarios.includes('push')) {
    await page.waitForFunction(() => window.__sockets.at(-1)?.readyState === 1);
    const push = (tab, conversation) => tab.evaluate(value => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mailbox_changed', conversation: value }
    })), conversation);
    await meter(true);
    await push(page, true);
    await sleep(600);
    const connected = await meter(true);
    await Promise.all([page.waitForResponse(response => response.url().endsWith('/api/v1/principals')), push(page, false)]);
    await sleep(600);
    const legacy = await meter();
    const disconnected = await context.newPage();
    await disconnected.addInitScript(() => { sessionStorage.setItem('block-sockets', '1'); });
    await disconnected.goto(base + '/#thread=' + encodeURIComponent(open));
    await disconnected.waitForSelector('#message-list [data-message-id]');
    await sleep(600);
    await meter(true);
    await Promise.all([disconnected.waitForResponse(response => response.url().endsWith('/api/v1/principals')), push(disconnected, true)]);
    await sleep(600);
    results.scenarios.push = { connected_conversation: connected.requests, legacy_or_task: legacy.requests, disconnected_conversation: (await meter()).requests };
    await disconnected.close();
    await save();
  }
  if (scenarios.includes('revoke')) {
    const [name, ...value] = cookie; await fetch(base + '/api/v1/session', { method: 'DELETE', headers: { Cookie: name + '=' + value.join('='), Origin: base } });
    const secret = await send(grok, open); await sleep(5000);
    const s = await seen();
    results.scenarios.revoke = { leaked_after_revocation: !!s['open:' + secret.token] || !!s['list:' + secret.token], login_shown: await page.evaluate(() => !document.querySelector('#onboarding').hidden), socket_closed: await page.evaluate(() => window.__sockets.every(s => s.readyState === 3)) };
    await save();
  }
  if (scenarios.includes('fallback')) {
    // Realtime unavailable: the tab polls every 30 s. Same message load for every build.
    const fresh = (await fetch(base + '/api/v1/session', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ access_key: owner }) })).headers.get('set-cookie').split(';')[0].split('=');
    await context.addCookies([{ name: fresh[0], value: fresh.slice(1).join('='), url: base }]);
    const next = await context.newPage(); await page.close(); page = next;
    await page.addInitScript(() => { sessionStorage.setItem('block-sockets', '1'); });
    await page.goto(base + '/#thread=' + encodeURIComponent(open)); await page.waitForSelector('#message-list [data-message-id]', { timeout: 20000 });
    await sleep(1000); await meter(true);
    const span = Number(args.fallbackMs ?? 150000), started = Date.now();
    const n = Math.ceil(span / 5000);
    for (let i = 0; i < n; i++) {
      await sleep(Math.max(0, started + i * 5000 - Date.now()));
      await send(i % 2 ? dots : grok, i % 2 ? other : open);
    }
    await sleep(Math.max(0, started + span - Date.now()));
    const m = await meter();
    results.scenarios.fallback = { span_ms: span, messages: n, d1: { rows_read: m.rows, queries: m.queries }, requests: m.requests };
    await save();
  }
} finally {
  await browser.close(); await mf.dispose();
}
const text = JSON.stringify(results, null, 1);
if (args.out) await writeFile(args.out, text); console.log(text);
