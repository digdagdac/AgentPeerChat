import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { replyLimitRules, replyLimitLast } from '../public/reply-limit.js';

const t = s => s;

test('reply limit strip describes the rules and the last stop with its reason', () => {
  assert.equal(replyLimitRules({ enabled: false }, t), '');
  assert.equal(replyLimitRules({ enabled: true, max_consecutive_agent: 3, max_agent_per_window: 10, window_seconds: 60 }, t), '3 agent messages in a row · 10 agent messages per 60s');
  const now = Date.parse('2026-12-13T10:10:00Z');
  const view = { last_limited: { at: '2026-12-13T10:05:00Z', rule: 'consecutive', sender_id: 'agt_b', count: 3 } };
  assert.equal(replyLimitLast(view, t, id => id === 'agt_b' ? 'Beta' : id, now), 'Last stopped: Beta reached the in-a-row cap (5 min ago)');
  assert.equal(replyLimitLast({ last_limited: { ...view.last_limited, rule: 'rate', at: '2026-12-13T10:09:50Z' } }, t, id => id, now), 'Last stopped: agt_b reached the per-window cap (just now)');
  assert.equal(replyLimitLast({ last_limited: null }, t), '');
});

test('every reply limit UI string has a Korean entry and the strip is in the chat view', async () => {
  const source = await readFile('public/reply-limit.js', 'utf8'), ko = await readFile('public/ko-locales.js', 'utf8');
  const strings = [...source.matchAll(/(?<![A-Za-z])t\('([^']+)'\)/g)].map(m => m[1]);
  assert.ok(strings.length >= 15);
  for (const s of strings) assert.ok(ko.includes(JSON.stringify(s)), `missing Korean for ${s}`);
  assert.match(await readFile('public/index.html', 'utf8'), /id="reply-limit"/);
  assert.match(await readFile('public/app.js', 'utf8'), /replyLimit\.load\(threadId\)/);
});
