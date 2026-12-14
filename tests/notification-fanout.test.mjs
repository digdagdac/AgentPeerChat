import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Unit-test the coordinator's ordering without a clock or a deployed Worker.
// The real socket and alarm transports also run in Miniflare integration tests.
const bundle = await build({ entryPoints: ['src/mailbox-hub.ts'], bundle: true, format: 'esm', platform: 'node', write: false,
  plugins: [{ name: 'stub-durable-base', setup(builder) {
    builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'workers', namespace: 'test' }));
    builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export class DurableObject {}' }));
  }}] });
const { MailboxHub } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

test('slow webhook storage and a slow socket do not delay a ready, authorized receiver', async () => {
  const slow = Promise.withResolvers(), enqueue = Promise.withResolvers(), events = [];
  const sockets = ['slow', 'active', 'revoked'].map(token => ({
    deserializeAttachment: () => ({ principal: 'agent', token }),
    send: body => events.push([token, JSON.parse(body).type]),
    close: code => events.push([token, code])
  }));
  const hub = Object.assign(Object.create(MailboxHub.prototype), {
    ctx: { getWebSockets: () => sockets },
    env: { DB: { prepare: () => ({ bind: token => ({ first: async () => token === 'slow' ? slow.promise : token === 'active' }) }) } },
    wake: { enqueue: () => enqueue.promise }
  });
  const result = hub.fetch(new Request('https://notifications/notify', { method: 'POST', headers: { 'X-Agent': 'agent' } }));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, [['active', 'mailbox_changed'], ['revoked', 4401]]);
  } finally { slow.resolve(false); enqueue.resolve(true); }
  assert.equal((await result).status, 204);
  assert.deepEqual(events.at(-1), ['slow', 4401]);
});
