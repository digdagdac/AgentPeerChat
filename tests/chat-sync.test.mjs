import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatSync } from '../public/chat-sync.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
test('a push reconciles a hidden tab once without re-enabling idle polling',async()=>{
 const f=fixture();await f.sync.start();f.env.visible=false;f.sync.availabilityChanged();assert.equal(f.timers.size,0);
 await f.sync.pushRefresh();assert.equal(f.env.calls,2);assert.equal(f.timers.size,0);
 f.env.online=false;await f.sync.pushRefresh();assert.equal(f.env.calls,2);f.sync.stop();
});
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(refresh = async () => {}, random = () => 0, options = {}) {
  let clock = 1000, nextId = 0;
  const timers = new Map(), states = [];
  const env = { visible: true, online: true, calls: 0, unauthorized: 0 };
  const sync = createChatSync({
    ...options,
    refresh: isCurrent => { env.calls++; return refresh(isCurrent); },
    onState: state => states.push(state),
    onUnauthorized: () => { env.unauthorized++; },
    isVisible: () => env.visible, isOnline: () => env.online,
    now: () => clock, random,
    setTimer: (callback, delay) => { const id = ++nextId; timers.set(id, { callback, delay }); return id; },
    clearTimer: id => timers.delete(id)
  });
  return {
    sync, env, states, timers,
    delay: () => [...timers.values()][0]?.delay,
    async tick() {
      assert.equal(timers.size, 1, 'only one poll should be scheduled');
      const [id, timer] = [...timers][0]; timers.delete(id);
      clock += timer.delay; timer.callback(); await settle();
    }
  };
}

test('polls after completion, records the successful time, and preserves jitter', async () => {
  const f = fixture(undefined, () => 0.5);
  await f.sync.start();
  assert.equal(f.env.calls, 1);
  assert.deepEqual(f.sync.snapshot(), { status: 'synced', lastSyncedAt: 1000 });
  assert.equal(f.delay(), 32500);
  await f.tick();
  assert.equal(f.env.calls, 2);
  assert.equal(f.sync.snapshot().lastSyncedAt, 33500);
});

test('a live realtime stream stretches idle polling and losing it restores the normal delay', async () => {
  let failing = false;
  const f = fixture(async () => { if (failing) throw new Error('Unavailable'); }, () => 0, { realtimeDelay: 120000 });
  await f.sync.start();
  assert.equal(f.delay(), 30000);
  f.sync.setRealtime(true);
  assert.equal(f.delay(), 120000, 'a pending poll is rescheduled with the realtime delay');
  await f.tick();
  assert.equal(f.delay(), 120000);
  await f.sync.pushRefresh();
  assert.equal(f.delay(), 120000, 'pushed refreshes keep the realtime delay');
  failing = true; await f.tick();
  assert.equal(f.delay(), 240000, 'failures still back off');
  f.sync.setRealtime(false);
  assert.equal(f.delay(), 240000, 'a failing sync keeps its backoff');
  failing = false; await f.tick();
  assert.equal(f.delay(), 30000);
  f.sync.setRealtime(true); f.sync.setRealtime(false);
  assert.equal(f.delay(), 30000);
});

test('hidden tabs pause polling and returning to the tab refreshes immediately', async () => {
  const f = fixture();
  await f.sync.start();
  f.env.visible = false; f.sync.availabilityChanged();
  assert.equal(f.sync.snapshot().status, 'paused');
  assert.equal(f.timers.size, 0);
  await f.sync.refresh();
  assert.equal(f.env.calls, 1);
  f.env.visible = true; f.sync.availabilityChanged();
  assert.equal(f.sync.snapshot().status, 'syncing');
  await settle();
  assert.equal(f.env.calls, 2, 'resume must not wait for a timer');
  assert.equal(f.delay(), 30000);
});

test('a tab that starts hidden loads once, then waits to be shown before polling', async () => {
  const f = fixture(); f.env.visible = false;
  await f.sync.start();
  assert.equal(f.env.calls, 1);
  assert.equal(f.timers.size, 0);
  f.env.visible = true; f.sync.availabilityChanged(); await settle();
  assert.equal(f.env.calls, 2);
  assert.equal(f.timers.size, 1);
  f.sync.stop();
});
test('offline startup waits for connectivity and does not poll until also visible', async () => {
  const f = fixture();
  f.env.online = false;
  await f.sync.start();
  assert.deepEqual(f.sync.snapshot(), { status: 'offline', lastSyncedAt: null });
  assert.equal(f.env.calls, 0);
  f.env.visible = false; f.env.online = true; f.sync.availabilityChanged();
  await settle();
  assert.equal(f.env.calls, 0);
  assert.equal(f.timers.size, 0);
  f.env.visible = true; f.sync.availabilityChanged();
  await settle();
  assert.equal(f.env.calls, 1);
});

test('failures back off to five minutes without advancing the successful sync time', async () => {
  let failing = false;
  const f = fixture(async () => { if (failing) throw new Error('Unavailable'); });
  await f.sync.start();
  failing = true;
  for (const expected of [60000, 120000, 240000, 300000, 300000]) {
    await f.tick();
    assert.equal(f.delay(), expected);
    assert.deepEqual(f.sync.snapshot(), { status: 'retrying', lastSyncedAt: 1000 });
  }
  f.env.online = false; f.sync.availabilityChanged();
  assert.equal(f.sync.snapshot().status, 'offline');
  assert.equal(f.timers.size, 0);
  failing = false; f.env.online = true; f.sync.availabilityChanged();
  await settle();
  assert.equal(f.env.calls, 7, 'reconnect bypasses backoff');
  assert.equal(f.sync.snapshot().status, 'synced');
  assert.equal(f.delay(), 30000);
});

test('overlapping refreshes coalesce into one trailing request and callers await it', async () => {
  const first = deferred(), trailing = deferred();
  let calls = 0, concurrent = 0, maximum = 0;
  const f = fixture(async () => {
    maximum = Math.max(maximum, ++concurrent);
    await (++calls === 1 ? first : trailing).promise;
    concurrent--;
  });
  let completed = false;
  const initial = f.sync.start().then(() => { completed = true; });
  await settle();
  const mutation = f.sync.refresh();
  f.env.visible = false; f.sync.availabilityChanged();
  f.env.visible = true; f.sync.availabilityChanged();
  assert.equal(f.env.calls, 1);
  assert.equal(f.timers.size, 0);
  first.resolve(); await settle();
  assert.equal(f.env.calls, 2);
  assert.equal(completed, false, 'callers wait for the fresh snapshot after their mutation');
  trailing.resolve(); await Promise.all([initial, mutation]);
  assert.equal(maximum, 1);
  assert.equal(f.env.calls, 2);
  assert.equal(f.timers.size, 1);
});

test('a tab hidden during a request stays paused when that request completes', async () => {
  const pending = deferred(), f = fixture(() => pending.promise);
  const initial = f.sync.start(); await settle();
  f.env.visible = false; f.sync.availabilityChanged();
  pending.resolve(); await initial;
  assert.deepEqual(f.sync.snapshot(), { status: 'paused', lastSyncedAt: 1000 });
  assert.equal(f.timers.size, 0);
});

test('expired sessions stop receiving and require sign-in exactly once', async () => {
  const f = fixture(async () => { throw Object.assign(new Error('Expired'), { status: 401 }); });
  await assert.rejects(f.sync.start(), /Expired/);
  assert.equal(f.env.unauthorized, 1);
  assert.deepEqual(f.sync.snapshot(), { status: 'idle', lastSyncedAt: null });
  f.sync.availabilityChanged(); await f.sync.refresh();
  assert.equal(f.timers.size, 0);
  assert.equal(f.env.calls, 1);
});

test('stopping invalidates in-flight work and stale failures cannot sign out a new session', async () => {
  const pending = deferred();
  let oldIsCurrent;
  const f = fixture(isCurrent => {
    if (!oldIsCurrent) { oldIsCurrent = isCurrent; return pending.promise; }
  });
  const old = f.sync.start(); await settle();
  f.sync.stop();
  assert.equal(oldIsCurrent(), false);
  await f.sync.start();
  pending.reject(Object.assign(new Error('Old session expired'), { status: 401 }));
  await old;
  assert.equal(f.env.unauthorized, 0);
  assert.equal(f.sync.snapshot().status, 'synced');
  assert.equal(f.timers.size, 1);
  f.sync.stop();
  assert.equal(f.timers.size, 0);
});

test('stopping before a scheduled refresh starts does not send a request', async () => {
  const f = fixture();
  const initial = f.sync.start();
  f.sync.stop(); await initial;
  assert.equal(f.env.calls, 0);
});

import { createCatchUp, createRealtimeTiming, messageHint } from '../public/chat-sync.js';
test('message hints need a thread id and positive seq; bare or malformed hints fall back',()=>{
 assert.deepEqual(messageHint({type:'mailbox_changed',thread_id:'thr_a',seq:4}),{thread_id:'thr_a',seq:4});
 for(const frame of [{type:'mailbox_changed'},{thread_id:'thr_a'},{thread_id:'',seq:1},{thread_id:'thr_a',seq:'4'},{thread_id:'thr_a',seq:0},null])assert.equal(messageHint(frame),null);
});
test('catch-up keeps one request per room and catches up once to the newest seq',async()=>{
 const gates=[],calls=[];let held=0;
 const catchUp=createCatchUp({load:(room,target)=>{calls.push([room,target]);const gate=deferred();gates.push(gate);return gate.promise.then(()=>held=Math.max(held,target));}});
 const first=catchUp.request('a',1);for(let seq=2;seq<=20;seq++)catchUp.request('a',seq);
 catchUp.request('b',3);
 assert.deepEqual(calls,[['a',1],['b',3]],'a burst never opens a second request for the same room');
 gates[0].resolve();await settle();
 assert.deepEqual(calls.at(-1),['a',20],'the follow-up jumps straight to the newest seq');
 gates[2].resolve();gates[1].resolve();await first;assert.equal(calls.length,3);assert.equal(catchUp.pending('a'),false);
});
test('catch-up stops when a pass makes no progress and starts fresh for later hints',async()=>{
 let held=5,calls=0;const catchUp=createCatchUp({load:async()=>{calls++;return held;}});
 await catchUp.request('a',9);assert.equal(calls,2,'one retry, then polling owns the gap');
 held=9;await catchUp.request('a',9);assert.equal(calls,3);
 const failing=createCatchUp({load:async()=>{throw Object.assign(new Error('x'),{status:500});}});
 await assert.rejects(failing.request('a',1));assert.equal(failing.pending('a'),false,'a failed request never blocks the room');
});
test('a stale or duplicate hint at or below the held seq costs no request when the loader checks first',async()=>{
 let calls=0,held=7;const catchUp=createCatchUp({load:async(room,target)=>{if(held>=target)return held;calls++;held=target;return held;}});
 await catchUp.request('a',7);await catchUp.request('a',3);assert.equal(calls,0);
 await catchUp.request('a',8);assert.equal(calls,1);
});
test('timing records only instrumented frames and keeps times, states and row counts',()=>{
 let clock=100;const sink={};const timing=createRealtimeTiming({now:()=>clock,sink});
 timing.frame({type:'mailbox_changed',thread_id:'thr_a',seq:3});assert.equal(timing.size(),0);
 timing.frame({type:'mailbox_changed',thread_id:'thr_a',seq:4,timing:{commit_at:10,do_at:20}});
 clock=150;timing.covered('thr_b',9,'response',{rows:1});assert.equal(timing.size(),1,'another room never closes the record');
 timing.covered('thr_a',4,'response',{rows:2});clock=170;timing.covered('thr_a',4,'render');
 assert.deepEqual(sink.__apcRealtimeTiming,[{seq:4,thread_id:'thr_a',commit_at:10,do_at:20,frame_at:100,response_at:150,rows:2,render_at:170}]);
});
