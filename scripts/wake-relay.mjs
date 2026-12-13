#!/usr/bin/env node
// AgentPeerChat wake relay: Oracle-relayed home LAN wake.
//
//   APC Worker  <-- polls (relay token) --  Oracle relay  <-- connects out (HMAC) --  home LAN relay  -- WoL -->  PC/WSL
//
// The home device opens the connection to Oracle first, so no router port
// forwarding or Internet-facing magic packet is needed. Every hop carries only
// machine_id, wake_attempt_id and deadline_at. The home relay checks its own
// target allowlist, the deadline, replay and the Oracle signature before sending
// a Wake-on-LAN packet on the local network.
//
// Usage:
//   node scripts/wake-relay.mjs oracle   (env: APC_URL, APC_RELAY_TOKEN, RELAY_SHARED_SECRET, PORT=8787, HOST=127.0.0.1)
//   node scripts/wake-relay.mjs home     (env: ORACLE_URL, RELAY_SHARED_SECRET, RELAY_TARGETS='{"agt_x":{"mac":"aa:bb:cc:dd:ee:ff","broadcast":"192.168.0.255"}}')
// RELAY_SHARED_SECRET is 64 hex characters shared only by the two relays.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createSocket } from 'node:dgram';
import { fileURLToPath } from 'node:url';

const MAX_SKEW_MS = 60_000;
const LONG_POLL_MS = 25_000;

export function magicPacket(mac) {
  const hex = String(mac).toLowerCase().replace(/[^0-9a-f]/g, '');
  if (!/^[0-9a-f]{12}$/.test(hex) || !/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(String(mac))) throw Error('Invalid MAC address.');
  const address = Buffer.from(hex, 'hex');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => address)]);
}

function key(secret) {
  if (!/^[0-9a-f]{64}$/i.test(secret || '')) throw Error('RELAY_SHARED_SECRET must be 64 hex characters.');
  return Buffer.from(secret, 'hex');
}
export function sign(secret, { ts, nonce, method, path, body = '' }) {
  return createHmac('sha256', key(secret)).update([ts, nonce, method, path, body].join('\n')).digest('hex');
}
function equal(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
// Remembers nonces (and wake attempt IDs) long enough to outlive their validity.
export function createReplayGuard(ttlMs = 2 * MAX_SKEW_MS, now = Date.now) {
  const seen = new Map();
  return value => {
    const t = now();
    for (const [k, exp] of seen) if (exp <= t) seen.delete(k);
    if (seen.has(value)) return false;
    seen.set(value, t + ttlMs); return true;
  };
}
export function signedHeaders(secret, method, path, body = '', now = Date.now) {
  const ts = String(now()), nonce = randomBytes(16).toString('hex');
  return { 'x-relay-ts': ts, 'x-relay-nonce': nonce, 'x-relay-sig': sign(secret, { ts, nonce, method, path, body }) };
}
export function verifySigned(secret, headers, { method, path, body = '' }, replay, now = Date.now) {
  const ts = headers['x-relay-ts'], nonce = headers['x-relay-nonce'], sig = headers['x-relay-sig'];
  if (!ts || !nonce || !sig || !/^\d{1,16}$/.test(ts) || !/^[0-9a-f]{32}$/.test(nonce)) return false;
  if (Math.abs(now() - Number(ts)) > MAX_SKEW_MS) return false;
  if (!equal(sig, sign(secret, { ts, nonce, method, path, body }))) return false;
  return replay(nonce);
}

// ---------- Oracle side ----------
export function createOracleRelay({ apcUrl, relayToken, secret, fetcher = fetch, now = Date.now, log = () => {} }) {
  if (!/^wrl_[a-f0-9]{64}$/.test(relayToken || '')) throw Error('APC_RELAY_TOKEN must be the relay token shown once by AgentPeerChat.');
  key(secret);
  const base = new URL(apcUrl).origin;
  const queue = new Map(); // wake_attempt_id -> item
  const handedOut = new Map(); // wake_attempt_id -> last hand-out time (re-offer after 30 s)
  const offerable = () => [...queue.values()].filter(item => Date.parse(item.deadline_at) > now() && !(handedOut.get(item.wake_attempt_id) > now() - 30_000));
  const handOut = items => { for (const item of items) handedOut.set(item.wake_attempt_id, now()); return items; };
  const waiters = new Set();
  const replay = createReplayGuard(undefined, now);
  const apc = (path, init = {}) => fetcher(base + '/api/v1' + path, { ...init, headers: { Authorization: 'Bearer ' + relayToken, 'Content-Type': 'application/json', ...(init.headers || {}) } });
  function flush() {
    for (const [id, item] of queue) if (Date.parse(item.deadline_at) <= now()) { queue.delete(id); handedOut.delete(id); }
    const items = offerable();
    if (!items.length || !waiters.size) return;
    const waiter = waiters.values().next().value; waiters.delete(waiter); waiter(handOut(items));
  }
  async function pollApc() {
    const response = await apc('/wake-relay/pending');
    if (!response.ok) { log({ code: 'apc_poll_failed', status: response.status }); return 10_000; }
    const data = await response.json();
    for (const item of data.items || []) {
      if (typeof item.machine_id === 'string' && typeof item.wake_attempt_id === 'string' && typeof item.deadline_at === 'string') queue.set(item.wake_attempt_id, item);
    }
    flush();
    return Math.max(1000, Math.min(Number(data.poll_after_ms) || 5000, 60_000));
  }
  async function report(wakeAttemptId, result) {
    const response = await apc(`/wake-relay/requests/${encodeURIComponent(wakeAttemptId)}/result`, { method: 'POST', body: JSON.stringify({ result }) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  }
  function send(res, status, payload) {
    const body = JSON.stringify(payload);
    // Responses are signed too, so the home relay only acts on Oracle's answers.
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...signedHeaders(secret, 'RESPONSE', String(status), body, now) });
    res.end(body);
  }
  async function handle(req, res) {
    const chunks = []; for await (const chunk of req) { chunks.push(chunk); if (chunks.reduce((n, c) => n + c.length, 0) > 4096) return send(res, 413, { error: 'too_large' }); }
    const body = Buffer.concat(chunks).toString('utf8'), path = new URL(req.url, 'http://relay').pathname;
    if (!verifySigned(secret, req.headers, { method: req.method, path, body }, replay, now)) return send(res, 401, { error: 'unauthorized' });
    if (req.method === 'GET' && path === '/home/next') {
      const ready = offerable();
      if (ready.length) return send(res, 200, { items: handOut(ready) });
      const timer = setTimeout(() => { waiters.delete(done); send(res, 200, { items: [] }); }, LONG_POLL_MS);
      const done = items => { clearTimeout(timer); send(res, 200, { items }); };
      waiters.add(done); req.on('close', () => { clearTimeout(timer); waiters.delete(done); });
      return;
    }
    if (req.method === 'POST' && path === '/home/result') {
      let parsed; try { parsed = JSON.parse(body); } catch { return send(res, 400, { error: 'invalid_json' }); }
      if (typeof parsed.wake_attempt_id !== 'string' || !['sent', 'unsupported', 'failed'].includes(parsed.result)) return send(res, 400, { error: 'invalid_result' });
      queue.delete(parsed.wake_attempt_id); handedOut.delete(parsed.wake_attempt_id);
      const result = await report(parsed.wake_attempt_id, parsed.result).catch(() => ({ status: 502, data: {} }));
      return send(res, result.status < 500 ? 200 : 502, { apc_status: result.status, state: result.data?.request?.state ?? null });
    }
    send(res, 404, { error: 'not_found' });
  }
  return { handle, pollApc, report, queue };
}

// ---------- Home side ----------
export function parseTargets(raw) {
  const value = JSON.parse(raw || '{}'), targets = new Map();
  for (const [machine, target] of Object.entries(value)) {
    if (!/^agt_[A-Za-z0-9_]+$/.test(machine) || !target || typeof target !== 'object') throw Error('RELAY_TARGETS maps Agent IDs to { mac, broadcast?, port? }.');
    magicPacket(target.mac);
    targets.set(machine, { mac: target.mac, broadcast: target.broadcast || '255.255.255.255', port: Number(target.port) || 9 });
  }
  return targets;
}
export function sendMagicPacket({ mac, broadcast, port }, createUdp = () => createSocket('udp4')) {
  return new Promise((resolve, reject) => {
    const socket = createUdp(), packet = magicPacket(mac);
    socket.once('error', error => { socket.close(); reject(error); });
    socket.bind(() => {
      socket.setBroadcast(true);
      socket.send(packet, 0, packet.length, port, broadcast, error => { socket.close(); error ? reject(error) : resolve(); });
    });
  });
}
// Decide and act on one item. Returns the result to report, or null to skip.
export async function handleHomeItem(item, { targets, seen, now = Date.now, wake = sendMagicPacket }) {
  if (!item || typeof item.wake_attempt_id !== 'string' || typeof item.machine_id !== 'string' || typeof item.deadline_at !== 'string') return null;
  const deadline = Date.parse(item.deadline_at);
  if (!Number.isFinite(deadline) || deadline <= now()) return null;        // expired: never act late
  if (!seen(item.wake_attempt_id)) return null;                           // replayed attempt
  const target = targets.get(item.machine_id);
  if (!target) return 'unsupported';                                      // not on this LAN's allowlist
  try { await wake(target); return 'sent'; } catch { return 'failed'; }
}
export function createHomeRelay({ oracleUrl, secret, targets, fetcher = fetch, now = Date.now, wake = sendMagicPacket, log = () => {} }) {
  key(secret);
  const base = new URL(oracleUrl).origin, replay = createReplayGuard(undefined, now), seen = createReplayGuard(24 * 3600_000, now);
  async function call(method, path, payload) {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const response = await fetcher(base + path, { method, headers: { 'Content-Type': 'application/json', ...signedHeaders(secret, method, path, body, now) }, ...(body ? { body } : {}) });
    const text = await response.text(), headers = Object.fromEntries(response.headers);
    if (!verifySigned(secret, headers, { method: 'RESPONSE', path: String(response.status), body: text }, replay, now)) throw Error('Unsigned or invalid relay response.');
    return { status: response.status, data: JSON.parse(text) };
  }
  async function once() {
    const next = await call('GET', '/home/next');
    if (next.status !== 200) { log({ code: 'oracle_unavailable', status: next.status }); return []; }
    const results = [];
    for (const item of next.data.items || []) {
      const result = await handleHomeItem(item, { targets, seen, now, wake });
      if (!result) continue;
      await call('POST', '/home/result', { wake_attempt_id: item.wake_attempt_id, result });
      results.push({ wake_attempt_id: item.wake_attempt_id, result });
      log({ code: 'wake_' + result, machine_id: item.machine_id });
    }
    return results;
  }
  return { once };
}

async function main(mode) {
  const log = entry => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
  const secret = process.env.RELAY_SHARED_SECRET;
  if (mode === 'oracle') {
    const relay = createOracleRelay({ apcUrl: process.env.APC_URL, relayToken: process.env.APC_RELAY_TOKEN, secret, log });
    const server = createServer((req, res) => relay.handle(req, res).catch(() => { res.writeHead(500); res.end(); }));
    server.listen(Number(process.env.PORT) || 8787, process.env.HOST || '127.0.0.1', () => log({ code: 'oracle_listening' }));
    for (;;) {
      let wait = 10_000;
      try { wait = await relay.pollApc(); } catch { log({ code: 'apc_poll_error' }); }
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
  if (mode === 'home') {
    const relay = createHomeRelay({ oracleUrl: process.env.ORACLE_URL, secret, targets: parseTargets(process.env.RELAY_TARGETS), log });
    for (;;) {
      try { await relay.once(); } catch { log({ code: 'oracle_poll_error' }); await new Promise(resolve => setTimeout(resolve, 5000)); }
    }
  }
  console.error('Usage: node scripts/wake-relay.mjs oracle|home'); process.exitCode = 2;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv[2]);
