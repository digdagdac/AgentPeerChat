import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// app.js starts the whole app when it is loaded, so the function is taken out of its text.
const app = await readFile('public/app.js', 'utf8');
const source = /^function createRoomRetry\([\s\S]*?^\}/m.exec(app)?.[0];
const passing = /^const passing = .*$/m.exec(app)?.[0], dates = /^function retryAfterSeconds\([\s\S]*?^\}/m.exec(app)?.[0];
const createRoomRetry = source && new Function(`${source}; return createRoomRetry;`)(), retryAfterSeconds = dates && new Function(`${dates}; return retryAfterSeconds;`)();

function setup({ answer = () => { throw Error('Failed to fetch'); }, random = () => 0.5 } = {}) {
  let time = 0, id = 0; const timers = new Map(), asked = [], waits = [], page = { hidden: false, online: true, wanted: true, clock: 0 };
  const made = createRoomRetry({
    load: async () => { asked.push(time / 1000); return answer(asked.length); }, available: () => !page.hidden && page.online, random, passing: new Function(`${passing}; return passing;`)(),
    now: () => time + page.clock, // A browser keeps the delay in 32 bits and runs a longer one at once.
    setTimer: (run, wait) => { waits.push(wait); timers.set(++id, { run, at: time + (wait > 2 ** 31 - 1 ? 1 : wait) }); return id; }, clearTimer: key => timers.delete(key)
  });
  const retry = { ...made, start: error => made.start(error, () => page.wanted) };
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const pass = async seconds => {
    const end = time + seconds * 1000;
    for (;;) { const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0]; if (!next || next[1].at > end) break; time = next[1].at; timers.delete(next[0]); next[1].run(); await settle(); }
    time = end;
  };
  return { retry, asked, page, timers, waits, pass, settle };
}
const lost = () => Error('Failed to fetch'), refused = (status, retryAfter) => Object.assign(Error('refused'), { status, retryAfter });

test('room retry: waits 3, 6, 12, 24, then 30 seconds and after five minutes 120: 15 requests in ten minutes, 40 in an hour', async () => {
  const { retry, asked, pass, timers } = setup(); retry.start(lost()); await pass(600);
  assert.deepEqual(asked, [3, 9, 21, 45, 75, 105, 135, 165, 195, 225, 255, 285, 315, 435, 555]); assert.equal(timers.size, 1);
  await pass(3000); assert.equal(asked.length, 40);
});
test('room retry: every delay is up to a fifth shorter or longer', async () => {
  for (const [value, share] of [[0, 0.8], [1, 1.2]]) {
    const { retry, asked, pass } = setup({ random: () => value }); retry.start(lost()); await pass(60 * share);
    assert.deepEqual(asked.map(at => Math.round(at / share)), [3, 9, 21, 45]);
  }
  // The pause that the server asked for only gets longer.
  for (const [value, at] of [[0, 20], [1, 24]]) { const { retry, asked, pass } = setup({ random: () => value }); retry.start(refused(429, 20)); await pass(25); assert.equal(asked[0], at); }
});
test('Retry-After: seconds stay as they are, a date counts from the clock of the server, however far away', () => {
  const now = Date.parse('2026-12-25T00:00:00Z'), later = seconds => new Date(now + seconds * 1000).toUTCString(), read = (value, date = null) => retryAfterSeconds(value, date, now);
  for (const [value, seconds] of [['60', 60], ['0', 0], ['7200', 7200], [null, 0]]) assert.equal(read(value), seconds, String(value));
  assert.equal(read(later(20)), 20); assert.equal(read(later(-3600)), 0); assert.equal(read(later(0)), 0); for (const seconds of [600, 86400 * 365]) assert.equal(read(later(seconds)), seconds);
  // The clock of this device is an hour behind and an hour ahead.
  for (const wrong of [3600, -3600]) assert.equal(read(later(wrong + 20), later(wrong)), 20);
  assert.ok(Number.isNaN(read('soon')));
});
test('room retry: asks for nothing before the time the server named, however it is written and however far away', async () => {
  const now = Date.parse('2026-12-25T00:00:00Z'), date = seconds => new Date(now + seconds * 1000).toUTCString(), far = 86400 * 40;
  for (const [name, value, due] of [['date in 600 s', date(600), 600], ['600', '600', 600], ['date in 40 days', date(far), far], ['40 days in seconds', String(far), far]]) for (const chance of [0, 0.5, 0.9999]) {
    const { retry, asked, waits, pass } = setup({ random: () => chance }); retry.start(refused(429, retryAfterSeconds(value, null, now)));
    await pass(due - 1); assert.deepEqual(asked, [], `${name}, ${chance}`); assert.ok(waits.every(wait => wait <= 300000), name);
    await pass(due * 0.2 + 1); assert.ok(asked[0] >= due && asked[0] <= due * 1.2, `${name}: ${asked[0]}`);
  }
  // No usable time: the usual first delay.
  for (const value of [date(-3600), 'soon', '', '-5']) { const { retry, asked, pass } = setup(); retry.start(refused(429, retryAfterSeconds(value, null, now))); await pass(2.9); assert.deepEqual(asked, []); await pass(0.1); assert.deepEqual(asked, [3], value); }
});
test('room retry: waking a millisecond early still waits for the server deadline', async () => {
  const { retry, asked, timers, pass } = setup({ random: () => 0 });
  retry.start(refused(429, 600));
  timers.values().next().value.at -= 1;
  await pass(599.999);
  assert.deepEqual(asked, []);
  await pass(0.001);
  assert.deepEqual(asked, [600]);
});
test('room retry: a long pause survives hiding, being offline and the clock, and another room ends it', async () => {
  for (const [key, away, back] of [['hidden', true, false], ['online', false, true]]) {
    const { retry, asked, page, timers, waits, pass } = setup(); retry.start(refused(503, 900)); await pass(100);
    page[key] = away; retry.availabilityChanged(); assert.equal(timers.size, 0); await pass(100); page[key] = back; retry.availabilityChanged(); await pass(699);
    assert.deepEqual(asked, []); await pass(1); assert.deepEqual(asked, [900]); assert.ok(waits.every(wait => wait <= 300000));
  }
  // The clock of the device is set back an hour, or the computer slept for an hour.
  for (const [clock, at] of [[-3600000, 4500], [3600000, 300]]) { const { retry, asked, page, pass } = setup({ random: () => 0 }); retry.start(refused(503, 900)); await pass(100); page.clock = clock; await pass(at - 100); assert.equal(asked[0], at); }
  const { retry, asked, timers, pass } = setup(); retry.start(refused(503, 900)); await pass(400); retry.stop(); assert.equal(timers.size, 0); await pass(2000); assert.deepEqual(asked, []);
});
test('room retry: another person or another room ends it before the next request', async () => {
  const { retry, asked, page, timers, pass, settle } = setup(); retry.start(lost()); await pass(4); page.wanted = false; await pass(600); assert.deepEqual(asked, [3]); assert.equal(timers.size, 0);
  page.wanted = true; retry.start(lost()); page.wanted = false; retry.availabilityChanged(); await settle(); assert.equal(asked.length, 1);
  retry.start(lost()); assert.equal(timers.size, 0);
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
