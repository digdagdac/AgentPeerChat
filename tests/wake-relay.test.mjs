import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { magicPacket, sign, signedHeaders, verifySigned, createReplayGuard, handleHomeItem, parseTargets, createOracleRelay, createHomeRelay } from '../scripts/wake-relay.mjs';

const secret = 'a'.repeat(64), relayToken = 'wrl_' + 'b'.repeat(64), machine = 'agt_home_pc';
const future = () => new Date(Date.now() + 60_000).toISOString();

test('magic packet is 6x0xFF then the MAC 16 times; malformed MACs are refused', () => {
  const packet = magicPacket('AA:BB:CC:DD:EE:01');
  assert.equal(packet.length, 102);
  assert.deepEqual([...packet.subarray(0, 6)], Array(6).fill(0xff));
  for (let i = 0; i < 16; i++) assert.equal(packet.subarray(6 + i * 6, 12 + i * 6).toString('hex'), 'aabbccddee01');
  for (const bad of ['aa:bb:cc', 'zz:bb:cc:dd:ee:ff', 'aabbccddeeff', '']) assert.throws(() => magicPacket(bad));
  assert.throws(() => parseTargets(JSON.stringify({ 'not-an-agent': { mac: 'aa:bb:cc:dd:ee:ff' } })));
  assert.equal(parseTargets(JSON.stringify({ [machine]: { mac: 'aa:bb:cc:dd:ee:ff' } })).get(machine).broadcast, '255.255.255.255');
});

test('signatures bind method, path, body and time; nonces cannot be replayed', () => {
  const headers = signedHeaders(secret, 'POST', '/home/result', '{"a":1}');
  const replay = createReplayGuard();
  assert.equal(verifySigned(secret, headers, { method: 'POST', path: '/home/result', body: '{"a":1}' }, replay), true);
  assert.equal(verifySigned(secret, headers, { method: 'POST', path: '/home/result', body: '{"a":1}' }, replay), false, 'replay');
  const other = signedHeaders(secret, 'POST', '/home/result', '{"a":1}');
  assert.equal(verifySigned(secret, other, { method: 'POST', path: '/home/result', body: '{"a":2}' }, createReplayGuard()), false, 'tampered body');
  assert.equal(verifySigned('c'.repeat(64), other, { method: 'POST', path: '/home/result', body: '{"a":1}' }, createReplayGuard()), false, 'wrong secret');
  const old = { ...other, 'x-relay-ts': String(Date.now() - 120_000) };
  old['x-relay-sig'] = sign(secret, { ts: old['x-relay-ts'], nonce: old['x-relay-nonce'], method: 'POST', path: '/home/result', body: '' });
  assert.equal(verifySigned(secret, old, { method: 'POST', path: '/home/result', body: '' }, createReplayGuard()), false, 'stale');
});

test('home relay acts only on allowlisted, unexpired, first-seen attempts', async () => {
  const woken = [], targets = parseTargets(JSON.stringify({ [machine]: { mac: 'aa:bb:cc:dd:ee:ff', broadcast: '192.168.0.255' } }));
  const options = { targets, seen: createReplayGuard(), wake: async target => woken.push(target) };
  assert.equal(await handleHomeItem({ machine_id: machine, wake_attempt_id: 'wake_1', deadline_at: new Date(Date.now() - 1).toISOString() }, options), null);
  assert.equal(await handleHomeItem({ machine_id: machine, wake_attempt_id: 'wake_2', deadline_at: future() }, options), 'sent');
  assert.equal(await handleHomeItem({ machine_id: machine, wake_attempt_id: 'wake_2', deadline_at: future() }, options), null, 'replay');
  assert.equal(await handleHomeItem({ machine_id: 'agt_elsewhere', wake_attempt_id: 'wake_3', deadline_at: future() }, options), 'unsupported');
  assert.equal(await handleHomeItem({ machine_id: machine, wake_attempt_id: 'wake_4', deadline_at: future() }, { ...options, wake: async () => { throw Error('no route'); } }), 'failed');
  assert.deepEqual(woken, [{ mac: 'aa:bb:cc:dd:ee:ff', broadcast: '192.168.0.255', port: 9 }]);
});

test('end to end: APC pending -> Oracle relay -> home relay (outbound connection) -> WoL -> result reported to APC', async t => {
  const reported = [], apcRequests = [];
  const deadline = future();
  const apcFetch = async (url, init) => {
    apcRequests.push({ url, auth: init.headers.Authorization });
    if (url.endsWith('/api/v1/wake-relay/pending')) return Response.json({ items: [{ machine_id: machine, wake_attempt_id: 'wake_e2e', deadline_at: deadline }], poll_after_ms: 5000 });
    reported.push({ url, body: JSON.parse(init.body) });
    return Response.json({ request: { wake_attempt_id: 'wake_e2e', state: 'wake_requested' } });
  };
  const oracle = createOracleRelay({ apcUrl: 'https://apc.example', relayToken, secret, fetcher: apcFetch });
  const server = createServer((req, res) => oracle.handle(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const oracleUrl = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await oracle.pollApc(), 5000);
  // An unsigned caller learns nothing.
  const anonymous = await fetch(oracleUrl + '/home/next');
  assert.equal(anonymous.status, 401); assert.doesNotMatch(await anonymous.text(), /wake_e2e/);
  const woken = [];
  const home = createHomeRelay({ oracleUrl, secret, targets: parseTargets(JSON.stringify({ [machine]: { mac: 'aa:bb:cc:dd:ee:ff' } })), wake: async target => woken.push(target.mac) });
  assert.deepEqual(await home.once(), [{ wake_attempt_id: 'wake_e2e', result: 'sent' }]);
  assert.deepEqual(woken, ['aa:bb:cc:dd:ee:ff']);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].url, 'https://apc.example/api/v1/wake-relay/requests/wake_e2e/result');
  assert.deepEqual(reported[0].body, { result: 'sent' });
  assert.ok(apcRequests.every(r => r.auth === 'Bearer ' + relayToken));
  assert.equal(oracle.queue.size, 0);
  // A home relay with the wrong secret rejects Oracle's answers instead of acting on them.
  await oracle.pollApc();
  const impostor = createHomeRelay({ oracleUrl, secret: 'd'.repeat(64), targets: new Map(), wake: async () => woken.push('impostor') });
  await assert.rejects(impostor.once());
  assert.deepEqual(woken, ['aa:bb:cc:dd:ee:ff']);
});
