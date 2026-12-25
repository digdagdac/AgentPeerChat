import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveWorkroomState,
  groupTasksIntoColumns,
  localizeEventKind,
  localizeEventBody,
  localizeAuditCommand,
  localizeTaskKind,
  localizeWakeState,
  localizeWakeReason,
  localizeHoldReason,
  formatThreadPreview
} from '../public/workroom.js';

test('v2.2 deriveWorkroomState cleanly separates all 5 similar recovery states without overlap', () => {
  const receipt = deriveWorkroomState({ id: 't1', status: 'assigned', workroom_status: 'receipt_pending' }, null);
  assert.deepEqual([receipt.key, receipt.tone, receipt.icon, receipt.label], ['receipt_pending', 'sky', '?', '수령 확인 대기']);

  const limited = deriveWorkroomState({ id: 't2', status: 'in_progress', workroom_status: 'limit_paused' }, null);
  assert.deepEqual([limited.key, limited.tone, limited.icon, limited.label], ['limit_paused', 'purple', '⊘', '한도 중단']);

  const exp1 = deriveWorkroomState({ id: 't3', status: 'assigned', workroom_status: 'wake_expired', wake_counters: [{ consecutive_expired_count: 1 }] }, null);
  assert.deepEqual([exp1.key, exp1.tone, exp1.icon, exp1.label], ['wake_expired', 'danger', '✕', '기상 만료 (1/2)']);

  const exp2 = deriveWorkroomState({ id: 't3', status: 'assigned', workroom_status: 'wake_expired', wake_counters: [{ consecutive_expired_count: 2 }] }, null);
  assert.deepEqual([exp2.key, exp2.tone, exp2.icon, exp2.label], ['wake_expired', 'danger', '!', '연속 2회 만료']);

  const inspect = deriveWorkroomState({ id: 't4', status: 'in_progress', workroom_status: 'needs_inspection', inspection_status: 'needs_inspection' }, null);
  assert.deepEqual([inspect.key, inspect.tone, inspect.icon, inspect.label], ['needs_inspection', 'danger', '🛡', '확인 필요']);

  const changed = deriveWorkroomState(
    { id: 't5', status: 'in_review', version: 5, active_submission_id: 'sub_v2' },
    { taskId: 't5', submissionId: 'sub_v1', version: 3 }
  );
  assert.deepEqual([changed.key, changed.tone, changed.icon, changed.label], ['review_changed', 'warn', '↻', '검토 대상 변경됨']);
});

test('groupTasksIntoColumns arranges sequential and parallel fan-in DAG tasks by topological depth', () => {
  const cols = groupTasksIntoColumns([
    { id: 'plan', depends_on: [] },
    { id: 'sched', depends_on: ['plan'] },
    { id: 'draft', depends_on: ['plan'] },
    { id: 'join', depends_on: ['sched', 'draft'] }
  ]);
  assert.equal(cols.length, 3);
  assert.deepEqual(cols[0].map(t => t.id), ['plan']);
  assert.deepEqual(cols[1].map(t => t.id), ['sched', 'draft']);
  assert.deepEqual(cols[2].map(t => t.id), ['join']);
});

test('Korean activity, audit, and delegation labels hide raw English system tokens', () => {
  assert.equal(localizeEventKind('progress'), '진행 보고');
  assert.equal(localizeEventKind('approved'), '외부 실행 승인');
  assert.equal(localizeEventKind('blocked'), '외부 승인 요청');
  assert.equal(localizeEventKind('effect_unknown'), '외부 실행 결과 불명');
  assert.equal(localizeEventBody('effect_unknown', 'effect unknown'), '외부 실행 결과가 불명확해 확인이 필요합니다.');
  assert.equal(localizeEventBody('progress', '초안 50% 완료'), '초안 50% 완료');
  assert.equal(localizeAuditCommand('report'), '진행 보고');
  assert.equal(localizeTaskKind('build'), '구현');
  assert.equal(localizeTaskKind('review'), '검토');
});

test('formatThreadPreview replaces system protocol tags and raw IDs while preserving user text', () => {
  assert.equal(formatThreadPreview('[APPROVED apr_aa6c0b378e12 tsk_6e801862465f] 승인', 'ko'), '외부 실행 승인: 승인');
  assert.equal(formatThreadPreview('[REVIEW tsk_6e801862465f430] 기획\n요약', 'ko'), '검토 요청: 기획');
  assert.equal(formatThreadPreview('[TASK tsk_6e801862465f4302] 파트너 행사 정리\nworkspace: -', 'ko'), '작업 배정: 파트너 행사 정리');
  assert.equal(formatThreadPreview('[CHANGES tsk_6e801862465f] 운영 시간 근거 보강 필요', 'ko'), '보완 요청: 운영 시간 근거 보강 필요');
  assert.equal(formatThreadPreview('[인계] 도츠 → 재배정\n[TASK tsk_6e801862465f4302] 정리', 'ko'), '작업 배정: 정리');
  assert.equal(formatThreadPreview('[WAKE wak_1234567890] 도츠: 새 작업 도착', 'ko'), '실행기 기상 요청: 도츠: 새 작업 도착');
  assert.equal(formatThreadPreview('[CANCELLED tsk_6e801862465f]', 'ko'), '작업 중단됨');
  // User-authored text must remain completely untouched
  assert.equal(formatThreadPreview('TASK 회의 일정과 REVIEW 의견을 공유합니다.', 'ko'), 'TASK 회의 일정과 REVIEW 의견을 공유합니다.');
  assert.equal(formatThreadPreview('기존 DM 직접 링크 이력 확인 메시지', 'ko'), '기존 DM 직접 링크 이력 확인 메시지');
});

test('receipt-pending wake states, reasons, and hold reasons localize to natural Korean without raw tokens', () => {
  assert.equal(localizeWakeState('manual_wake_needed'), '수동 기상 필요');
  assert.equal(localizeWakeState('waiting'), '기상 대기');
  assert.equal(localizeWakeState('wake_requested'), '기상 요청됨');
  assert.equal(localizeWakeState('runner_ready'), '실행기 준비됨');
  assert.equal(localizeWakeState('claimed'), '작업 수령됨');
  assert.equal(localizeWakeState('expired'), '기한 만료');
  assert.equal(localizeWakeState('cancelled'), '취소됨');
  assert.equal(localizeWakeReason('manual_adapter'), '수동 기상 방식');
  assert.equal(localizeWakeReason('dispatch_uncertain'), '기상 전달 확인 불명');
  assert.equal(localizeWakeReason('manual_adapter; deadline_passed'), '수동 기상 방식 · 5분 기한 만료');
  assert.equal(localizeHoldReason('evidence_access_lost'), '인계 근거 열람 권한 상실');
  assert.equal(localizeHoldReason('evidence_mismatch'), '인계 근거 해시 불일치');
});

test('workroom flow strip is height-capped and scrolls so the team chat stays visible', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../public/workroom.css', import.meta.url), 'utf8');
  const base = css.match(/\.workroom-pipeline\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(base, /max-height:\s*min\(\s*\d+px\s*,\s*\d+vh\s*\)/, 'desktop flow strip needs a max-height');
  assert.match(base, /overflow-y:\s*auto/, 'desktop flow strip must scroll instead of pushing the chat');
  const mobile = css.slice(css.indexOf('@media (max-width: 800px)'));
  assert.match(mobile, /\.workroom-pipeline \.wr-track\s*\{\s*display:\s*none/, 'phones show one line until the flow is opened');
  assert.match(mobile, /\.is-open \.wr-track\s*\{[^}]*overflow:\s*auto[^}]*max-height:\s*clamp\([^;]*140px\)/, 'the opened flow is capped and scrolls');
});

test('phones, low windows and an open keyboard share one rule for the compact room', async () => {
  const { readFile } = await import('node:fs/promises');
  const { ONE_COLUMN, isShortScreen } = await import('../public/pwa.js');
  for (const file of ['style.css', 'chat-workspace.css', 'chat-images.css', 'workroom.css']) {
    const css = await readFile(new URL('../public/' + file, import.meta.url), 'utf8');
    assert.ok(css.includes(`@media ${ONE_COLUMN}`), `${file} switches to one column with the script`);
    assert.doesNotMatch(css, /@media\s*\(max-width:\s*800px\)\s*\{/, `${file} has no second rule for one column`);
  }
  const short = (height, layoutHeight, oneColumn = true, typing = false) => isShortScreen({ height, layoutHeight, oneColumn, typing });
  assert.equal(short(390, 390), true, 'phone on its side');
  assert.equal(short(539, 839), true, 'keyboard over the page');
  assert.equal(short(539, 539, true, true), true, 'keyboard that resizes the page');
  assert.equal(short(508, 508), false, 'small phone with its address bar');
  assert.equal(short(539, 839, false), false, 'desktop windows keep their layout');
});
