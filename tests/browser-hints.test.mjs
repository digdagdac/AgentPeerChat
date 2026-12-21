// Item 105: a committed message reaches browser hubs without waiting on Agent hubs,
// and the hint carries routing data only to readers that may already see the room.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

let mf, db, putMessage, directory;
const stub = { name: 'stub', setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cf', namespace: 'stub' })); b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' })); } };
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'apc-hints-'));
  const out = join(directory, 'tasks.mjs');
  await build({ stdin: { contents: "export { putMessage } from './src/tasks.ts';", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, format: 'esm', platform: 'neutral', plugins: [stub], outfile: out, logLevel: 'error' });
  ({ putMessage } = await import(pathToFileURL(out).href));
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'hints', modules: true, script: 'export default {fetch(){return new Response("")}}', compatibilityDate: '2026-10-02', d1Databases: { DB: 'hints' } }] }));
  db = await mf.getD1Database('DB');
  for (const f of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile('migrations/' + f, 'utf8')).replaceAll('\n', ' '));
  await db.batch([
    db.prepare("INSERT INTO principals(id,name,kind) VALUES ('own_1','Owner','owner'),('hum_in','Member','human'),('hum_out','Outsider','human'),('agt_a','A','agent'),('agt_b','B','agent')"),
    db.prepare("INSERT INTO threads(id,title,created_by,kind) VALUES ('thr_room','Room','agt_a','group')"),
    db.prepare("INSERT INTO thread_members(thread_id,principal_id) VALUES ('thr_room','agt_a'),('thr_room','agt_b'),('thr_room','hum_in')")
  ]);
});
after(async () => { await mf?.dispose(); if (directory) await rm(directory, { recursive: true, force: true }); });

function hubs({ agentGate } = {}) {
  const calls = [];
  return { calls, namespace: { getByName: name => ({ fetch: async request => {
    const body = await request.text();
    calls.push({ name, path: new URL(request.url).pathname, body: body ? JSON.parse(body) : null, at: calls.length });
    if (!name.startsWith('browser:') && agentGate) await agentGate;
    return new Response(null, { status: 204 });
  } }) } };
}
let n = 0;
const message = (key = 'k' + ++n) => ({ id: 'msg_' + key, thread_id: 'thr_room', sender_id: 'agt_a', type: 'text', content: 'secret body ' + key, idempotency_key: key, request_hash: 'h' + key, recipients: ['agt_b'] });
const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(check()); };

test('browser hubs get the hint while the Agent hub is still blocked', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const { calls, namespace } = hubs({ agentGate: gate });
  const pending = putMessage({ DB: db, NOTIFICATIONS: namespace }, undefined, 'https://hub.test', message());
  await until(() => calls.filter(c => c.name.startsWith('browser:')).length === 2);
  assert.equal(calls.filter(c => c.name === 'agt_b').length, 1, 'the Agent hub was called and is still pending');
  const browsers = calls.filter(c => c.name.startsWith('browser:'));
  assert.deepEqual(browsers.map(c => c.name).sort(), ['browser:hum_in', 'browser:own_1'], 'non-member humans are never notified');
  const result = await Promise.race([pending.then(r => r), new Promise(r => setTimeout(() => r('blocked'), 50))]);
  assert.equal(result, 'blocked', 'the request still waits for the Agent hub; only browsers were unblocked');
  release(); const { message: stored } = await pending;
  for (const call of browsers) assert.deepEqual(call.body, { thread_id: 'thr_room', seq: stored.seq }, 'routing data only, no body or names');
});

test('a replayed message notifies no browser and the hint can be switched off', async () => {
  const first = message('replay');
  const one = hubs(); await putMessage({ DB: db, NOTIFICATIONS: one.namespace }, undefined, 'https://hub.test', first);
  const two = hubs(); const replay = await putMessage({ DB: db, NOTIFICATIONS: two.namespace }, undefined, 'https://hub.test', first);
  assert.equal(replay.replayed, true); assert.equal(two.calls.filter(c => c.name.startsWith('browser:')).length, 0);
  const off = hubs(); await putMessage({ DB: db, NOTIFICATIONS: off.namespace, BROWSER_MESSAGE_HINTS: '0' }, undefined, 'https://hub.test', message());
  const browsers = off.calls.filter(c => c.name.startsWith('browser:'));
  assert.equal(browsers.length, 2); for (const call of browsers) assert.equal(call.body, null, 'rollback sends the legacy bare hint');
  const timed = hubs(); await putMessage({ DB: db, NOTIFICATIONS: timed.namespace, REALTIME_TIMING: '1' }, undefined, 'https://hub.test', message());
  for (const call of timed.calls.filter(c => c.name.startsWith('browser:'))) assert.ok(Number.isSafeInteger(call.body.commit_at));
});

test('a failing browser hub never fails the committed message', async () => {
  const namespace = { getByName: name => ({ fetch: async () => { if (name.startsWith('browser:')) throw new Error('down'); return new Response(null, { status: 204 }); } }) };
  const result = await putMessage({ DB: db, NOTIFICATIONS: namespace }, undefined, 'https://hub.test', message());
  assert.equal(result.replayed, false); assert.ok(result.message.seq > 0);
});
