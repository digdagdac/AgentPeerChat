// The hub delivers signed executor hints with global fetch(). A receiver Worker on the same account's
// workers.dev is unreachable that way (Cloudflare error 1042) unless the hub routes fetch() as public traffic.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

export async function hubConfig() {
  const text = await readFile('wrangler.jsonc', 'utf8');
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
}

test('hub routes global fetch() as public traffic so same-account receivers are reachable', async () => {
  const config = await hubConfig();
  assert.deepEqual(config.compatibility_flags, ['global_fetch_strictly_public']);
  assert.equal(config.compatibility_date, '2026-10-02');
  assert.ok(!(config.compatibility_flags ?? []).includes('global_fetch_private_origin'));
});

test('a normal deployment keeps variables set on the Worker and ships no photo settings of its own', async () => {
  const config = await hubConfig();
  assert.equal(config.keep_vars, true);
  assert.deepEqual(Object.keys(config.vars ?? {}).filter(name => name.startsWith('AGENTPEERCHAT_IMAGE_')), []);
});

test('the hub bundle boots and serves under its production compatibility flags', async t => {
  const config = await hubConfig();
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'compat-flags', modules: true, script: bundled.outputFiles[0].text,
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags, d1Databases: { DB: 'compat-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
    bindings: { SETUP_SECRET: 'compat-flags-local-fixture-secret' }, serviceBindings: { ASSETS: async () => new Response('ok') } }] }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  for (const name of (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${name}`, 'utf8')).replaceAll('\n', ' '));
  }
  const res = await mf.dispatchFetch('http://localhost/api/v1/status');
  assert.equal(res.status, 200);
  await res.arrayBuffer();
});
