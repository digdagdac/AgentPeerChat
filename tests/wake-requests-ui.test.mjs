import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WAKE_STEPS, wakeStepIndex, remainingSeconds, wakeOutcomeLabel, wakeReasonLabel } from '../public/wake-requests.js';
import { koTranslations } from '../public/ko-locales.js';

test('stepper follows waiting -> wake requested -> runner ready -> claimed; closed outcomes are labelled', () => {
  assert.deepEqual(WAKE_STEPS.map(([state]) => state), ['waiting', 'wake_requested', 'runner_ready', 'claimed']);
  assert.equal(wakeStepIndex('waiting'), 0); assert.equal(wakeStepIndex('manual_wake_needed'), 0);
  assert.equal(wakeStepIndex('runner_ready'), 2); assert.equal(wakeStepIndex('claimed'), 3);
  assert.equal(wakeOutcomeLabel('expired'), 'Expired after 5 minutes'); assert.equal(wakeOutcomeLabel('claimed'), '');
  assert.match(wakeReasonLabel('provider_rejected; deadline_passed'), /refused/);
  assert.equal(wakeReasonLabel('unknown_code'), '');
});

test('countdown shows only while the runner has not reported ready', () => {
  const now = Date.parse('2026-12-13T00:00:00Z'), deadline_at = '2026-12-13T00:04:00Z';
  assert.equal(remainingSeconds({ state: 'wake_requested', deadline_at }, now), 240);
  assert.equal(remainingSeconds({ state: 'waiting', deadline_at }, now + 600_000), 0);
  assert.equal(remainingSeconds({ state: 'runner_ready', deadline_at }, now), null);
  assert.equal(remainingSeconds({ state: 'expired', deadline_at }, now), null);
});

test('every wake card string has a Korean translation', async () => {
  const source = await import('node:fs/promises').then(fs => fs.readFile('public/wake-requests.js', 'utf8'));
  const keys = [...source.matchAll(/(?<![A-Za-z])t\('([^']+)'/g)].map(m => m[1]).concat(WAKE_STEPS.map(([, label]) => label),
    ['manual_wake_needed', 'expired', 'cancelled'].map(wakeOutcomeLabel),
    ['manual_adapter', 'adapter_unconfigured', 'adapter_unavailable', 'provider_rejected', 'dispatch_uncertain', 'relay_unavailable', 'relay_unsupported', 'relay_failed', 'cancelled_by_owner'].map(wakeReasonLabel));
  const literal = [...source.matchAll(/\[(?:'[a-z_]*'), '([^']+)'\]/g)].map(m => m[1]);
  const missing = [...new Set([...keys, ...literal])].filter(key => key && !Object.hasOwn(koTranslations, key));
  assert.deepEqual(missing, []);
});
