import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// app.js starts the whole app when it is loaded, so the function is taken out of its text.
const app = await readFile('public/app.js', 'utf8');
const source = /^function createRoomRetry\([\s\S]*?^\}/m.exec(app)?.[0];
const createRoomRetry = source && new Function(`${source}; return createRoomRetry;`)();

function setup({ answer = () => { throw Error('Failed to fetch'); } } = {}) {
  let time = 0, id = 0; const timers = new Map(), asked = [], page = { hidden: false, online: true };
  const retry = createRoomRetry({
    load: async () => { asked.push(time / 1000); return answer(asked.length); }, available: () => !page.hidden && page.online,
    now: () => time, setTimer: (run, wait) => { timers.set(++id, { run, at: time + wait }); return id; }, clearTimer: key => timers.delete(key)
  });
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const pass = async seconds => {
    const end = time + seconds * 1000;
    for (;;) { const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0]; if (!next || next[1].at > end) break; time = next[1].at; timers.delete(next[0]); next[1].run(); await settle(); }
    time = end;
  };
  return { retry, asked, page, timers, pass, settle };
}
const lost = () => Error('Failed to fetch'), refused = (status, retryAfter) => Object.assign(Error('refused'), { status, retryAfter });

test('room retry: waits 3, 6, 12, 24 and then 30 seconds, about 22 requests in ten minutes', async () => {
  const { retry, asked, pass, timers } = setup(); retry.start(lost()); await pass(600);
  assert.deepEqual(asked.slice(0, 6), [3, 9, 21, 45, 75, 105]); assert.equal(asked.length, 22); assert.equal(timers.size, 1);
});
test('room retry: ends with the first answer', async () => {
  const { retry, asked, pass, timers } = setup({ answer: n => { if (n < 3) throw lost(); } }); retry.start(lost()); await pass(600);
  assert.deepEqual(asked, [3, 9, 21]); assert.equal(timers.size, 0);
});
test('room retry: a refusal ends it, 429 and 5xx do not, and Retry-After is kept', async () => {
  for (const status of [400, 401, 403, 404]) {
    const { retry, asked, pass } = setup({ answer: () => { throw refused(status); } });
    retry.start(refused(status)); await pass(60); assert.deepEqual(asked, [], String(status));
    retry.start(lost()); await pass(600); assert.equal(asked.length, 1, String(status));
  }
  for (const status of [429, 500, 503]) { const { retry, asked, pass } = setup(); retry.start(refused(status, 0)); await pass(3); assert.deepEqual(asked, [3], String(status)); }
  const { retry, asked, page, pass, settle } = setup(); retry.start(refused(429, 20)); await pass(5);
  page.hidden = true; retry.availabilityChanged(); await pass(5); page.hidden = false; retry.availabilityChanged(); await settle();
  assert.deepEqual(asked, []); await pass(10); assert.deepEqual(asked, [20]);
});
test('room retry: rests while hidden or offline, and coming back tries once at once', async () => {
  for (const [key, away, back] of [['hidden', true, false], ['online', false, true]]) {
    const { retry, asked, page, timers, pass, settle } = setup(); retry.start(lost()); await pass(4); assert.deepEqual(asked, [3]);
    page[key] = away; retry.availabilityChanged(); assert.equal(timers.size, 0); await pass(300); assert.equal(asked.length, 1);
    page[key] = back; retry.availabilityChanged(); retry.availabilityChanged(); await settle(); assert.deepEqual(asked, [3, 304]);
    await pass(30); assert.deepEqual(asked, [3, 304, 307, 313, 325]); assert.equal(timers.size, 1);
  }
  // The first load fails in a page that was never shown.
  const { retry, asked, page, pass, settle } = setup(); page.hidden = true; retry.start(lost()); await pass(60); assert.deepEqual(asked, []);
  page.hidden = false; retry.availabilityChanged(); await settle(); assert.deepEqual(asked, [60]);
});
test('room retry: a request on its way gets no second one, and a stopped chain stays stopped', async () => {
  let fail; const { retry, asked, timers, pass, settle } = setup({ answer: () => new Promise((_, reject) => { fail = reject; }) });
  retry.start(lost()); await pass(3); for (let i = 0; i < 3; i++) retry.availabilityChanged(); await pass(100); assert.deepEqual(asked, [3]);
  retry.stop(); fail(lost()); await settle(); await pass(100); assert.deepEqual(asked, [3]); assert.equal(timers.size, 0);
  // Another room: its own chain, and the late failure of the first one does not touch it.
  retry.start(lost()); await pass(3); const late = fail; retry.start(lost()); late(lost()); await settle(); assert.equal(timers.size, 1);
  retry.stop(); retry.availabilityChanged(); await pass(100); assert.equal(asked.length, 2); assert.equal(timers.size, 0);
});
test('app.js stops the chain on another room, on sign-out, on a new sign-in link and when the room has loaded', () => {
  for (const place of [/function authMode\(mode\) \{\s*openRoom = null; roomRetry\.stop\(\);/, /openRoom = null; roomRetry\.stop\(\); workroom\.setTab/, /chatSync\.stop\(\);roomRetry\.stop\(\);/, /openRoom = threadId; roomRetry\.stop\(\);/]) assert.match(app, place);
  // Loaded by itself, a room is not marked as read behind another page of the app.
  assert.match(app, /force:forceScroll&&!byItself/);
});