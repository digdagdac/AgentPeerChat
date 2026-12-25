// AgentPeerChat Single Workroom v2.2 — Live Product Controller
// Wires group rooms to GET /threads/{id}/workroom, POST /threads/{id}/plan,
// and task/approval/wake commands with stable Idempotency-Keys, monotonic snapshot
// guards, pinned review-version detection, and 5-state visual separation.

// Read through the module object: during an update pwa.js can still be the release before, without this name.
import * as pwa from './pwa.js';
void import('./update-guard.js').catch(()=>{}); // fills in for older files while a release goes out
// An app.js from before this release does not say that it keeps the end of the chat, and one from before 7f31d0a does not keep it.
// The same lines are in pwa.js and workroom.js, as either can be the older one; the first to run takes it on. They do not wait for
// update-guard.js, because the phone can be turned before it arrives. The rule is the one in app.js, so next to 7f31d0a nothing is added.
setTimeout(()=>{
 const list=globalThis.document?.querySelector?.('#message-list');if(!list?.dataset||'keepsLatest'in list.dataset||!globalThis.ResizeObserver)return;
 list.dataset.keepsLatest='beside an older app.js';let latest=true,height=0;
 list.addEventListener('scroll',()=>{if(height&&list.clientHeight===height)latest=list.scrollHeight-list.scrollTop-list.clientHeight<100;});
 new ResizeObserver(()=>{height=list.clientHeight;if(latest)list.scrollTop=list.scrollHeight;}).observe(list);
});

export const EVENT_KIND_KO = {
  created: '작업 생성',
  goal_created: '요청 생성',
  goal_planned: '계획 확정',
  goal_done: '요청 완료',
  assigned: '작업 배정',
  started: '작업 시작',
  progress: '진행 보고',
  submitted: '결과 제출',
  approved: '외부 실행 승인',
  rejected: '외부 실행 거절',
  review_approved: '검토 통과',
  changes_requested: '보완 요청',
  done: '단계 완료',
  blocked: '외부 승인 요청',
  effect_started: '외부 실행 시작',
  effect_reported: '외부 실행 결과 보고',
  effect_unknown: '외부 실행 결과 불명',
  effect_confirmed: '외부 실행 확인',
  inspection_resolved: '점검 처리 완료',
  stage_approved: '내부 단계 승인',
  reassigned: '담당자 재배정',
  reviewer_changed: '검토자 변경',
  paused: '일시 정지',
  resumed: '작업 재개',
  cancelled: '작업 중단',
  failed: '작업 실패',
  stalled: '진행 보류',
  availability_changed: '수신 상태 변경',
  handoff: '다음 단계 인계'
};

export const AUDIT_COMMAND_KO = {
  report: '진행 보고',
  start: '작업 시작',
  submit: '결과 제출',
  heartbeat: '상태 갱신',
  block: '외부 승인 요청',
  fail: '실패 보고',
  effect: '외부 실행 보고',
  approval_start: '외부 실행 시작',
  review: '검토 판정'
};

export const TASK_KIND_KO = {
  build: '구현',
  review: '검토',
  research: '조사',
  plan: '기획',
  ops: '운영',
  design: '디자인',
  test: '검증',
  docs: '문서',
  general: '일반'
};

export function localizeEventKind(kind) {
  return EVENT_KIND_KO[kind] || '작업 기록';
}

export function localizeAuditCommand(command) {
  return AUDIT_COMMAND_KO[command] || '실행 요청';
}

export function localizeTaskKind(kind) {
  return TASK_KIND_KO[kind] || String(kind || '일반');
}

export function localizeAvailabilityReason(reason) {
  if (!reason) return '사용량 한도 초과';
  const map = {
    limited: '사용량 한도 초과',
    rate_limited: '사용량 한도 초과',
    quota_exceeded: '사용량 한도 초과',
    unavailable: '일시 사용 불가',
    offline: '오프라인'
  };
  return map[reason] || '사용량 한도';
}

export function localizeWakeState(state) {
  if (!state) return '확인 대기';
  const map = {
    waiting: '기상 대기',
    wake_requested: '기상 요청됨',
    manual_wake_needed: '수동 기상 필요',
    runner_ready: '실행기 준비됨',
    ready: '준비됨',
    claimed: '작업 수령됨',
    expired: '기한 만료',
    cancelled: '취소됨'
  };
  return map[state] || '확인 대기';
}

export function localizeWakeReason(reason) {
  if (!reason) return '수령 확인 대기';
  const map = {
    manual_adapter: '수동 기상 방식',
    dispatch_uncertain: '기상 전달 확인 불명',
    adapter_unconfigured: '기상 연동 미설정',
    adapter_unavailable: '기상 연동 일시 불가',
    relay_unavailable: '릴레이 연결 불가',
    provider_rejected: '기상 요청 거절됨',
    deadline_passed: '5분 기한 만료',
    cancelled_by_owner: '소유자 취소',
    agent_limited: '공급자 한도 중단',
    task_cancelled: '작업 중단',
    reassigned: '담당자 재배정'
  };
  const parts = String(reason).split(';').map(s => s.trim()).filter(Boolean);
  if (parts.length > 1) return parts.map(p => map[p] || '추가 확인 필요').join(' · ');
  return map[parts[0]] || '추가 확인 필요';
}

export function localizeHoldReason(reason) {
  const map = {
    evidence_access_lost: '인계 근거 열람 권한 상실',
    evidence_access_unknown: '인계 근거 확인 불가',
    evidence_mismatch: '인계 근거 해시 불일치',
    evidence_held: '인계 근거 확인 보류',
    needs_inspection: '외부 실행 확인 필요'
  };
  return map[reason] || '인계 근거 확인 보류';
}

export function localizeEventBody(kind, body) {
  if (!body || typeof body !== 'string') return '';
  const trimmed = body.trim();
  const exactMap = {
    'effect unknown': '외부 실행 결과가 불명확해 확인이 필요합니다.',
    'effect confirmed': '외부 실행 반영이 확인되었습니다.',
    'effect failed': '외부 실행이 실패로 보고되었습니다.',
    'effect not_applied': '외부 실행이 미적용으로 확인되었습니다.',
    'started': '작업을 시작했습니다.',
    'approved': '외부 실행을 승인했습니다.',
    'rejected': '외부 실행을 거절했습니다.',
    'cancelled': '작업을 중단했습니다.',
    'paused': '작업을 일시 정지했습니다.',
    'resumed': '작업을 재개했습니다.'
  };
  const lower = trimmed.toLowerCase();
  if (exactMap[lower]) return exactMap[lower];
  if (lower.startsWith('effect unknown')) {
    const rest = trimmed.slice('effect unknown'.length).replace(/^[\s:·-]+/, '').trim();
    return rest ? `외부 실행 결과 불명 · ${rest}` : exactMap['effect unknown'];
  }
  if (lower.startsWith('effect confirmed')) {
    const rest = trimmed.slice('effect confirmed'.length).replace(/^[\s:·-]+/, '').trim();
    return rest ? `외부 실행 확인 · ${rest}` : exactMap['effect confirmed'];
  }
  if (lower.startsWith('effect failed')) {
    const rest = trimmed.slice('effect failed'.length).replace(/^[\s:·-]+/, '').trim();
    return rest ? `외부 실행 실패 · ${rest}` : exactMap['effect failed'];
  }
  if (lower.startsWith('effect not_applied')) {
    const rest = trimmed.slice('effect not_applied'.length).replace(/^[\s:·-]+/, '').trim();
    return rest ? `외부 실행 미적용 · ${rest}` : exactMap['effect not_applied'];
  }
  return trimmed;
}

const stripSystemIds = text => text
  .replace(/\b(?:tsk|apr|goal|wak|sub|asg|msg|thr|agt|hum)_[a-zA-Z0-9_-]{6,}\b/g, '')
  .replace(/\s{2,}/g, ' ')
  .trim();

export function formatThreadPreview(content, lang = 'ko') {
  if (typeof content !== 'string') return '';
  const raw = content.trim();
  if (!raw) return '';
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let targetLine = lines[0] || '';
  if (targetLine.startsWith('[인계]') && lines[1]?.startsWith('[')) {
    targetLine = lines[1];
  }
  const match = /^\[(TASK|REVIEW|APPROVED|REJECTED|CHANGES|HANDOFF|STALLED|FAILED|CANCELLED|GOAL DONE|GOAL|WAKE)\s+([^\]]+)\]\s*(.*)$/.exec(targetLine);
  if (!match) return content;

  const tag = match[1];
  const rest = stripSystemIds(match[3] || '');
  const nextLine = stripSystemIds(lines[1] && !/^Run:/i.test(lines[1]) && !/^workspace:/i.test(lines[1]) && !/^reviewer:/i.test(lines[1]) ? lines[1] : '');
  const ko = lang !== 'en' && lang !== 'zh';
  const labels = ko ? {
    TASK: '작업 배정',
    REVIEW: '검토 요청',
    APPROVED: '외부 실행 승인',
    REJECTED: '외부 실행 거절',
    CHANGES: '보완 요청',
    HANDOFF: '작업 인계',
    STALLED: '진행 보류',
    FAILED: '작업 실패',
    CANCELLED: '작업 중단됨',
    GOAL: '새 작업 요청',
    'GOAL DONE': '요청 완료 요약',
    WAKE: '실행기 기상 요청'
  } : {
    TASK: 'Task assigned',
    REVIEW: 'Review requested',
    APPROVED: 'Approved',
    REJECTED: 'Rejected',
    CHANGES: 'Changes requested',
    HANDOFF: 'Task handoff',
    STALLED: 'Task stalled',
    FAILED: 'Task failed',
    CANCELLED: 'Task cancelled',
    GOAL: 'New goal',
    'GOAL DONE': 'Goal completed',
    WAKE: 'Wake requested'
  };
  const label = labels[tag] || tag;
  if (tag === 'GOAL DONE') return label;
  const detail = rest || (tag === 'GOAL' ? nextLine : '');
  return detail ? `${label}: ${detail}` : label;
}

export function deriveWorkroomState(task, pinnedReview) {
  if (!task) return { key: 'empty', tone: 'muted', icon: '○', label: '대기' };
  const isReviewChanged = task.status === 'in_review' && pinnedReview && pinnedReview.taskId === task.id && (
    (pinnedReview.submissionId && task.active_submission_id && pinnedReview.submissionId !== task.active_submission_id) ||
    (pinnedReview.version && task.version > pinnedReview.version)
  );
  if (isReviewChanged) return { key: 'review_changed', tone: 'warn', icon: '↻', label: '검토 대상 변경됨' };
  if (task.workroom_status === 'needs_inspection' || task.inspection_status === 'needs_inspection') {
    return { key: 'needs_inspection', tone: 'danger', icon: '🛡', label: '확인 필요' };
  }
  if (task.workroom_status === 'evidence_held' || task.handoff_held) {
    return { key: 'evidence_held', tone: 'danger', icon: '🔒', label: '근거 확인 보류' };
  }
  if (task.workroom_status === 'limit_paused') return { key: 'limit_paused', tone: 'purple', icon: '⊘', label: '한도 중단' };
  if (task.workroom_status === 'receipt_pending') return { key: 'receipt_pending', tone: 'sky', icon: '?', label: '수령 확인 대기' };
  if (task.workroom_status === 'wake_waiting') return { key: 'wake_waiting', tone: 'sky', icon: '⏳', label: '기상 대기 (5분 기한)' };
  if (task.workroom_status === 'runner_ready') return { key: 'runner_ready', tone: 'ok', icon: '●', label: '실행기 준비됨' };
  if (task.workroom_status === 'wake_expired') {
    const maxExp = Math.max(0, ...(task.wake_counters || []).map(c => c.consecutive_expired_count || 0));
    return { key: 'wake_expired', tone: 'danger', icon: maxExp >= 2 ? '!' : '✕', label: maxExp >= 2 ? `연속 ${maxExp}회 만료` : '기상 만료 (1/2)', consecutiveExpired: maxExp };
  }
  switch (task.status) {
    case 'done': return { key: 'done', tone: 'ok', icon: '✓', label: task.stage_approval_mode === 'owner_gate' ? '통과 · 승인 대기' : '통과' };
    case 'in_progress': return { key: 'in_progress', tone: 'brand', icon: '…', label: task.attempt > 1 ? `보완 중 (${task.attempt}차)` : '응답 대기' };
    case 'in_review': return { key: 'in_review', tone: 'warn', icon: '◎', label: '검토 대기' };
    case 'awaiting_approval': return { key: 'awaiting_approval', tone: 'warn', icon: '🛡', label: '외부 승인 대기' };
    case 'assigned': return { key: 'assigned', tone: 'brand', icon: '●', label: task.attempt > 1 ? `${task.attempt}차 준비` : '배정됨' };
    case 'paused': return { key: 'paused', tone: 'muted', icon: '⏸', label: '일시 정지' };
    case 'cancelled': return { key: 'cancelled', tone: 'muted', icon: '■', label: '중단됨' };
    case 'failed': return { key: 'failed', tone: 'danger', icon: '✕', label: '실패' };
    default: return { key: 'waiting', tone: 'muted', icon: '○', label: '선행 대기' };
  }
}

export function groupTasksIntoColumns(tasks) {
  if (!tasks || !tasks.length) return [];
  const byId = new Map(tasks.map(t => [t.id, t]));
  const depthOf = new Map();
  const compute = (id, seen = new Set()) => {
    if (depthOf.has(id)) return depthOf.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    const task = byId.get(id);
    if (!task || !task.depends_on?.length) { depthOf.set(id, 0); return 0; }
    const d = 1 + Math.max(...task.depends_on.map(dep => byId.has(dep) ? compute(dep, seen) : 0));
    depthOf.set(id, d);
    return d;
  };
  for (const t of tasks) compute(t.id);
  const cols = new Map();
  for (const t of tasks) {
    const d = depthOf.get(t.id) ?? 0;
    if (!cols.has(d)) cols.set(d, []);
    cols.get(d).push(t);
  }
  return [...cols.entries()].sort(([a], [b]) => a - b).map(([, list]) => list);
}

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

export function createWorkroomUI({ api, toast, nameOf = id => id, getMe = () => null, onMutated = () => {}, refs }) {
  let threadId = null;
  let threadKind = null;
  let snapshot = null;
  let selectedTaskId = null;
  let activeTab = 'chat'; // 'chat' | 'artifacts' | 'activity' | 'manage'
  let flowOpen = false; // phones show the stage flow as one line until it is tapped
  let latestCursor = 0;
  let latestSeqSeen = 0;
  let maxVersionSeen = 0;
  const taskVersionsSeen = new Map(); // taskId -> highest version seen in this room
  let loadSeq = 0;
  let pinnedReview = null; // { taskId, submissionId, attempt, version, evidenceHash }
  let conflictMessage = null;
  let showPlanForm = false;
  let showCheckpointSheet = false;
  const executionRecordChecks = new Map(); // taskId -> { checkedAt, detail, wakes, error }
  const checkpointVerification = new Map(); // taskId -> { checkedAt, ok, held, reason }
  const PENDING_KEY_STORAGE = 'agentpeerchat.workroom.pendingKeys';
  const loadStoredKeys = () => {
    try {
      const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(PENDING_KEY_STORAGE) : null;
      return raw ? new Map(Object.entries(JSON.parse(raw))) : new Map();
    } catch { return new Map(); }
  };
  const pendingKeys = loadStoredKeys(); // actionKey -> { key, fingerprint }
  const persistKeys = () => {
    try {
      if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(PENDING_KEY_STORAGE, JSON.stringify(Object.fromEntries(pendingKeys)));
    } catch {}
  };
  const planDrafts = new Map(); // threadId -> { text, stages: [...] }
  const inspectDrafts = new Map(); // taskId -> { note, safe_to_retry }
  const reviewDrafts = new Map(); // taskId -> { note }
  const proxyDrafts = new Map(); // taskId -> { summary }

  const stableKey = (actionKey, payload) => {
    const fp = JSON.stringify(payload ?? {});
    const existing = pendingKeys.get(actionKey);
    if (existing && existing.fingerprint === fp) return existing.key;
    const key = `wr-${actionKey}-${crypto.randomUUID()}`;
    pendingKeys.set(actionKey, { key, fingerprint: fp });
    persistKeys();
    return key;
  };
  const clearKey = actionKey => { pendingKeys.delete(actionKey); persistKeys(); };
  const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

  const mobileMq = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(pwa.ONE_COLUMN ?? '(max-width: 800px)')
    : null;
  const isMobileViewport = () => Boolean(mobileMq?.matches);

  function setTab(nextTab) {
    activeTab = nextTab;
    renderVisibility();
    render();
  }

  function renderVisibility() {
    const isGroup = Boolean(threadId && threadKind === 'group');
    const mobile = isMobileViewport();
    if (!mobile && activeTab === 'manage') activeTab = 'chat';
    if (refs.pipeline) refs.pipeline.hidden = !isGroup || !snapshot?.tasks?.length;
    if (refs.tabs) refs.tabs.hidden = !isGroup;
    if (refs.nonTransitionHint) {
      refs.nonTransitionHint.hidden = !isGroup || !(activeTab === 'chat' || (mobile && activeTab === 'manage'));
      refs.nonTransitionHint.dataset.tab = activeTab;
    }
    if (refs.panel) {
      refs.panel.hidden = !isGroup || mobile;
      refs.panel.dataset.mobileHidden = String(activeTab !== 'manage');
    }
    if (refs.managePane) {
      refs.managePane.hidden = !isGroup || !mobile || activeTab !== 'manage';
    }
    const showChat = !isGroup || activeTab === 'chat';
    if (refs.messageList) refs.messageList.hidden = !showChat;
    if (refs.composeForm && isGroup) refs.composeForm.hidden = !showChat;
    if (refs.replyLimit) refs.replyLimit.dataset.wrTabHidden = String(isGroup && !showChat);
    if (refs.roomWork) refs.roomWork.dataset.wrTabHidden = String(isGroup && (!showChat || Boolean(snapshot?.tasks?.length)));
    if (refs.jumpLatest) refs.jumpLatest.dataset.wrTabHidden = String(isGroup && !showChat);
    if (refs.artifactsPane) refs.artifactsPane.hidden = !isGroup || activeTab !== 'artifacts';
    if (refs.activityPane) refs.activityPane.hidden = !isGroup || activeTab !== 'activity';
    if (refs.mobileAlert) refs.mobileAlert.hidden = !isGroup || activeTab === 'manage' || !getTopAlert();
    if (refs.tabs) {
      for (const btn of refs.tabs.querySelectorAll('[data-wr-tab]')) {
        const active = btn.dataset.wrTab === activeTab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      }
    }
  }

  function getTopAlert() {
    if (conflictMessage) return { tone: 'danger', text: conflictMessage, btn: '최신 상태 불러오기', onClick: () => { conflictMessage = null; void load(threadId, threadKind, { force: true }); } };
    const selected = getSelectedTask();
    if (!selected) return null;
    const st = deriveWorkroomState(selected, pinnedReview);
    if (st.key === 'review_changed') return { tone: 'warn', text: `검토 대상 변경됨 (${selected.title}) · 최신 버전 불러오기 필요`, btn: '최신 불러오기', onClick: () => { pinReviewFor(selected); render(); } };
    if (st.key === 'needs_inspection') return { tone: 'danger', text: `외부 실행 확인 필요 (${selected.title}) · 타 작업은 계속 진행`, btn: '점검 열기', onClick: () => setTab('manage') };
    if (st.key === 'evidence_held') return { tone: 'danger', text: `인계 근거 확인 보류 (${selected.title}) · 접근권 또는 해시 점검 필요`, btn: '관리 열기', onClick: () => setTab('manage') };
    if (st.key === 'receipt_pending') return { tone: 'sky', text: `수령 확인 대기 (${selected.title}) · 실행 기록 대조 필요`, btn: '기록 확인', onClick: () => { setTab('manage'); void inspectExecutionRecord(selected); } };
    if (st.key === 'wake_waiting') return { tone: 'sky', text: `기상 대기 (${selected.title}) · 5분 준비 기한 진행 중`, btn: '상태 보기', onClick: () => setTab('manage') };
    if (st.key === 'limit_paused') return { tone: 'purple', text: `한도 중단 (${selected.title}) · 자동 재배정 없음`, btn: '관리 열기', onClick: () => setTab('manage') };
    if (st.key === 'wake_expired') return { tone: 'danger', text: `${st.label} (${selected.title})`, btn: '관리 열기', onClick: () => setTab('manage') };
    return null;
  }

  function getSelectedTask() {
    const tasks = snapshot?.tasks || [];
    return tasks.find(t => t.id === selectedTaskId) || tasks.find(t => !['done', 'cancelled'].includes(t.status)) || tasks[0] || null;
  }

  function pinReviewFor(task) {
    if (!task || task.status !== 'in_review') { pinnedReview = null; return; }
    const activeSub = (task.submissions || []).find(s => s.id === task.active_submission_id) || (task.submissions || []).at(-1);
    pinnedReview = {
      taskId: task.id,
      submissionId: task.active_submission_id || activeSub?.id || null,
      attempt: task.attempt,
      version: task.version,
      evidenceHash: activeSub?.evidence_hash || null
    };
  }

  async function mutate(actionKey, path, data, onSuccessMsg, method = 'POST') {
    if (isOffline()) { toast('오프라인 상태에서는 작업 상태를 변경할 수 없습니다.'); return null; }
    try {
      const key = stableKey(actionKey, data);
      const res = await api(path, { method, data, key });
      clearKey(actionKey);
      conflictMessage = null;
      if (onSuccessMsg) toast(onSuccessMsg);
      await load(threadId, threadKind, { force: true });
      onMutated();
      return res;
    } catch (error) {
      if (error.status === 409) {
        clearKey(actionKey);
        conflictMessage = `상태 충돌(409): ${error.message}`;
        toast(conflictMessage);
        await load(threadId, threadKind, { force: true });
      } else {
        toast(error.message || '요청을 처리하지 못했습니다.');
      }
      return null;
    }
  }

  function renderPipeline() {
    if (!refs.pipeline) return;
    const tasks = snapshot?.tasks || [];
    if (!tasks.length) { refs.pipeline.replaceChildren(); return; }
    const cols = groupTasksIntoColumns(tasks);
    const track = el('div', 'wr-track');
    cols.forEach((colTasks, colIdx) => {
      const colEl = el('div', colTasks.length > 1 ? 'wr-col parallel' : 'wr-col');
      for (const task of colTasks) {
        const st = deriveWorkroomState(task, pinnedReview);
        const btn = el('button', `wr-node${task.id === selectedTaskId ? ' selected' : ''}`);
        btn.type = 'button';
        btn.dataset.taskId = task.id;
        const ring = el('div', `wr-ring ${st.tone}`, (nameOf(task.assignee_id) || '?').slice(0, 2));
        ring.append(el('span', `wr-corner ${st.tone}`, st.icon));
        const meta = el('div', 'wr-node-meta');
        meta.append(
          el('span', 'wr-node-stage', task.title),
          el('span', 'wr-node-name', nameOf(task.assignee_id)),
          el('span', `wr-node-state ${st.tone}`, st.label)
        );
        btn.append(ring, meta);
        btn.addEventListener('click', () => {
          selectedTaskId = task.id;
          if (!pinnedReview || pinnedReview.taskId !== task.id) pinReviewFor(task);
          render();
        });
        colEl.append(btn);
      }
      track.append(colEl);
      if (colIdx < cols.length - 1) {
        const nextCol = cols[colIdx + 1];
        const joinProg = (snapshot.parallel_progress || []).find(p => nextCol.some(nt => nt.id === p.join_task_id));
        const allDone = colTasks.every(t => t.status === 'done');
        const hasGate = colTasks.some(t => t.stage_approval_mode === 'owner_gate');
        const arrow = el('div', 'wr-arrow');
        arrow.append(
          el('div', `wr-arrow-line${allDone ? ' ok' : joinProg ? ' warn' : ''}`),
          el('span', 'wr-arrow-label', joinProg ? joinProg.label : (hasGate ? '단계 승인' : '자동 인계'))
        );
        track.append(arrow);
      }
    });
    track.id = 'workroom-flow';
    // The summary button stays in place across refreshes, so it keeps the focus.
    if (flowSummary.parentNode !== refs.pipeline) refs.pipeline.replaceChildren(flowSummary);
    refs.pipeline.querySelector('.wr-track')?.remove();
    refs.pipeline.append(track);
    renderFlowSummary(tasks);
  }

  const flowSummary = el('button', 'wr-pipeline-summary');
  flowSummary.type = 'button';
  flowSummary.setAttribute('aria-controls', 'workroom-flow');
  flowSummary.addEventListener('click', () => { flowOpen = !flowOpen; renderFlowSummary(snapshot?.tasks || []); });
  function renderFlowSummary(tasks) {
    refs.pipeline.classList.toggle('is-open', flowOpen);
    flowSummary.setAttribute('aria-expanded', String(flowOpen));
    const task = getSelectedTask();
    if (!task) return;
    const st = deriveWorkroomState(task, pinnedReview);
    flowSummary.replaceChildren(
      el('span', `wr-dot ${st.tone}`),
      el('span', 'wr-pipeline-now', [task.title, nameOf(task.assignee_id), st.label].filter(Boolean).join(' · ')),
      el('span', 'wr-pipeline-count', `${tasks.indexOf(task) + 1}/${tasks.length} ${flowOpen ? '▴' : '▾'}`)
    );
  }

  function renderArtifacts() {
    if (!refs.artifactsPane) return;
    refs.artifactsPane.replaceChildren();
    const tasks = snapshot?.tasks || [];
    const items = [];
    const approvalReceipts = [];
    for (const task of tasks) {
      for (const sub of task.submissions || []) items.push({ task, sub });
      for (const apr of task.approvals || []) {
        if (apr.status === 'approved' || apr.effect_status) {
          const lease = (task.effect_leases || []).find(l => l.approval_id === apr.id) || null;
          approvalReceipts.push({ task, apr, lease });
        }
      }
    }
    if (!items.length && !approvalReceipts.length) {
      refs.artifactsPane.append(el('div', 'wr-card', '아직 제출된 결과물이나 외부 실행 영수증이 없습니다.'));
      return;
    }
    for (const { task, sub } of items) {
      const tone = sub.review_status === 'approved' ? 'ok' : sub.review_status === 'changes_requested' ? 'warn' : 'brand';
      const statusText = sub.review_status === 'approved' ? '통과 · 확정' : sub.review_status === 'changes_requested' ? '반려 · 보존됨' : '검토 대기';
      const card = el('article', `wr-card ${tone}`);
      const head = el('div', 'wr-panel-head');
      head.append(el('h3', '', `${task.title} · v${sub.attempt}`), el('span', `wr-badge ${tone}`, statusText));
      card.append(head);
      const whoLine = sub.recorded_by
        ? `담당자: ${nameOf(sub.author_id)} · 실제 등록자: ${nameOf(sub.recorded_by)}`
        : `작성자: ${nameOf(sub.author_id)}`;
      card.append(el('span', 'wr-muted', whoLine), el('p', '', sub.summary));
      if (sub.urls?.length) {
        const evList = el('div', 'wr-evidence-list');
        for (const u of sub.urls) evList.append(el('span', 'wr-evidence-chip', u));
        card.append(evList);
      }
      const tech = el('div', 'wr-tech');
      const det = document.createElement('details');
      det.append(el('summary', '', '상세 기록 보기'), el('pre', '', `submission_id=${sub.id}\nattempt=${sub.attempt}, task_version=${sub.task_version}\nevidence_hash=${sub.evidence_hash}${sub.recorded_by ? `\nrecorded_by=${sub.recorded_by}` : ''}`));
      tech.append(det);
      card.append(tech);
      refs.artifactsPane.append(card);
    }
    for (const { task, apr, lease } of approvalReceipts) {
      const effState = apr.effect_status || lease?.state || 'approved';
      const tone = effState === 'succeeded' || effState === 'resolved_done' ? 'ok' : effState === 'unknown' || effState === 'started' ? 'danger' : 'brand';
      const badge = effState === 'succeeded' ? '외부 실행 완료' : effState === 'unknown' ? '외부 결과 불명 · 확인 필요' : effState === 'started' ? '외부 실행 시작됨 · 보고 대기' : effState === 'failed' ? '외부 실행 실패' : '승인됨 · 실행대기';
      const card = el('article', `wr-card ${tone}`);
      const head = el('div', 'wr-panel-head');
      head.append(el('h3', '', `외부 실행 영수증 · ${task.title}`), el('span', `wr-badge ${tone}`, badge));
      card.append(head);
      card.append(
        el('span', 'wr-muted', `승인자: ${apr.decided_by ? nameOf(apr.decided_by) : '-'} · 대상: ${apr.target || apr.category}`),
        el('p', '', apr.effect_detail || apr.reason || '외부 실행 승인 기록')
      );
      if (lease?.external_receipt_id) {
        card.append(el('span', 'wr-evidence-chip', `외부 영수증: ${lease.external_receipt_id}`));
      }
      const tech = el('div', 'wr-tech');
      const det = document.createElement('details');
      det.append(el('summary', '', '승인·영수증 상세'), el('pre', '', `approval_id=${apr.id}\nstatus=${apr.status}, effect_status=${apr.effect_status ?? '-'}\nlease_state=${lease?.state ?? '-'}, holder=${lease?.holder_id ?? '-'}\nexternal_receipt_id=${lease?.external_receipt_id ?? '-'}\nrequest_hash=${apr.request_hash ?? '-'}`));
      tech.append(det);
      card.append(tech);
      refs.artifactsPane.append(card);
    }
  }

  function renderActivity() {
    if (!refs.activityPane) return;
    refs.activityPane.replaceChildren();
    const events = snapshot?.activity || [];
    const audits = snapshot?.stale_audits || [];
    const headCard = el('div', 'wr-card');
    headCard.append(el('span', 'wr-muted', `활동 커서: ${snapshot?.activity_cursor ?? 0} · 스냅샷 기준 동기화`));
    refs.activityPane.append(headCard);

    for (const audit of audits) {
      const card = el('article', 'wr-card warn');
      const h = el('div', 'wr-panel-head');
      h.append(el('h3', '', '늦은 응답 무시됨'), el('span', 'wr-badge warn', `${audit.hit_count}회 집계`));
      card.append(h, el('p', '', `${nameOf(audit.actor_id)}의 이전 실행권 요청(${localizeAuditCommand(audit.command)})이 현재 상태를 변경하지 않고 차단되었습니다.`));
      const tech = el('div', 'wr-tech');
      const det = document.createElement('details');
      det.append(el('summary', '', '기술 상세'), el('pre', '', `code=stale_attempt_ignored\ncommand=${audit.command}\nreason=${audit.reason}\ntask_id=${audit.task_id}\nrejected_attempt=${audit.rejected_attempt ?? '-'}\nrejected_assignment_id=${audit.rejected_assignment_id ?? '-'}`));
      tech.append(det);
      card.append(tech);
      refs.activityPane.append(card);
    }
    if (!events.length && !audits.length) {
      refs.activityPane.append(el('div', 'wr-card', '아직 작업방 활동 기록이 없습니다.'));
      return;
    }
    for (const ev of [...events].reverse()) {
      const card = el('article', 'wr-card');
      const h = el('div', 'wr-panel-head');
      h.append(el('h3', '', `${nameOf(ev.actor_id)} · ${localizeEventKind(ev.kind)}`), el('span', 'wr-badge muted', `#${ev.seq}`));
      card.append(h);
      const displayBody = localizeEventBody(ev.kind, ev.body);
      if (displayBody) card.append(el('p', '', displayBody));
      const tech = el('div', 'wr-tech');
      const det = document.createElement('details');
      det.append(el('summary', '', '상세 기록'), el('pre', '', JSON.stringify({ kind: ev.kind, ...(ev.body ? { raw_body: ev.body } : {}), ...(ev.data || {}) }, null, 2)));
      tech.append(det);
      card.append(tech);
      refs.activityPane.append(card);
    }
  }

  function getPlanDraft(agents) {
    let draft = planDrafts.get(threadId);
    if (!draft) {
      const defaultRev = snapshot?.roles?.review?.principal_id || '';
      draft = {
        text: '',
        stages: [
          { title: '기획', assignee_id: agents[0]?.id || '', reviewer_id: defaultRev, depends_on: [], owner_gate: false },
          { title: '', assignee_id: agents[1]?.id || agents[0]?.id || '', reviewer_id: defaultRev, depends_on: ['#1'], owner_gate: false }
        ]
      };
      planDrafts.set(threadId, draft);
    }
    return draft;
  }

  function renderPlanBuilder(container) {
    const members = (snapshot?.members || []).filter(m => m.active);
    const agents = members.filter(m => m.kind === 'agent');
    const isOwner = Boolean(snapshot?.viewer?.is_owner);
    const isLead = Boolean(snapshot?.viewer?.is_lead);
    const card = el('section', 'wr-card brand');
    card.append(el('h3', '', '단일 작업방 일괄 계획 제출'), el('p', '', '목표와 필요한 순차·병렬 단계, 담당자, 별도 검토자를 한 번에 제출합니다.'));
    if (!isOwner && !isLead) {
      card.append(el('p', 'wr-muted', '소유자 또는 위임받은 방 팀장만 일괄 계획을 제출할 수 있습니다.'));
      container.append(card);
      return;
    }
    const draft = getPlanDraft(agents);
    const form = document.createElement('form');
    form.className = 'wr-step-list';
    const goalField = el('label', 'wr-field', '목표 요약');
    const goalInput = document.createElement('input');
    goalInput.required = true;
    goalInput.placeholder = '예: 파트너 행사 안내문 작성';
    goalInput.value = draft.text || '';
    goalInput.addEventListener('input', () => { draft.text = goalInput.value; });
    goalField.append(goalInput);
    form.append(goalField);

    draft.stages.forEach((stage, idx) => {
      const stageCard = el('div', 'wr-card');
      stageCard.dataset.stageIndex = String(idx);
      const sHead = el('div', 'wr-panel-head');
      sHead.append(el('strong', '', `${idx + 1}단계 (#${idx + 1})`));
      if (idx >= 2) {
        const delBtn = el('button', 'wr-btn', '삭제');
        delBtn.type = 'button'; delBtn.style.minHeight = '32px'; delBtn.style.padding = '4px 8px';
        delBtn.addEventListener('click', () => {
          draft.stages.splice(idx, 1);
          renderPanel();
        });
        sHead.append(delBtn);
      }
      stageCard.append(sHead);

      const tField = el('label', 'wr-field', idx === 1 ? '2단계 제목 (선택, 비워두면 생략)' : `${idx + 1}단계 제목`);
      const tInput = document.createElement('input');
      tInput.required = idx === 0;
      tInput.placeholder = idx === 1 ? '비워두면 1단계만 생성' : '예: 초안 작성';
      tInput.value = stage.title || '';
      tInput.addEventListener('input', () => { stage.title = tInput.value; });
      tField.append(tInput);

      const aField = el('label', 'wr-field', `${idx + 1}단계 담당자`);
      const aSel = document.createElement('select');
      for (const ag of agents) { const o = document.createElement('option'); o.value = ag.id; o.textContent = ag.name; aSel.append(o); }
      if (stage.assignee_id && agents.some(a => a.id === stage.assignee_id)) aSel.value = stage.assignee_id;
      else if (agents[0]) stage.assignee_id = aSel.value = agents[0].id;
      aSel.addEventListener('change', () => { stage.assignee_id = aSel.value; });
      aField.append(aSel);

      const rField = el('label', 'wr-field', '별도 검토자 (선택)');
      const rSel = document.createElement('select');
      const noneOpt = document.createElement('option'); noneOpt.value = ''; noneOpt.textContent = '검토자 없음'; rSel.append(noneOpt);
      for (const m of members) { const o = document.createElement('option'); o.value = m.id; o.textContent = m.name; rSel.append(o); }
      rSel.value = stage.reviewer_id || '';
      rSel.addEventListener('change', () => { stage.reviewer_id = rSel.value; });
      rField.append(rSel);

      stageCard.append(tField, aField, rField);

      if (idx > 0) {
        const depWrap = el('div', 'wr-field');
        depWrap.append(el('span', 'wr-muted', '선행 단계 (복수 선택 시 병렬 합류 · 미선택 시 병렬 시작)'));
        const depRow = el('div', 'wr-actions');
        for (let prev = 0; prev < idx; prev++) {
          const refKey = `#${prev + 1}`;
          const lbl = el('label', 'wr-check');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = (stage.depends_on || []).includes(refKey);
          cb.addEventListener('change', () => {
            const set = new Set(stage.depends_on || []);
            if (cb.checked) set.add(refKey); else set.delete(refKey);
            stage.depends_on = [...set];
          });
          lbl.append(cb, el('span', '', `${refKey} ${draft.stages[prev].title || `${prev + 1}단계`}`));
          depRow.append(lbl);
        }
        depWrap.append(depRow);
        stageCard.append(depWrap);
      }

      if (isOwner) {
        const gateLabel = el('label', 'wr-check');
        const gateCheck = document.createElement('input');
        gateCheck.type = 'checkbox';
        gateCheck.checked = Boolean(stage.owner_gate);
        gateCheck.addEventListener('change', () => { stage.owner_gate = gateCheck.checked; });
        gateLabel.append(gateCheck, el('span', '', `${idx + 1}단계 완료 후 선택적 내부 단계 승인 켜기 (A06)`));
        stageCard.append(gateLabel);
      }
      form.append(stageCard);
    });

    if (draft.stages.length < 20) {
      const addStageBtn = el('button', 'wr-btn full', '+ 단계 추가 (순차·병렬 분기)');
      addStageBtn.type = 'button';
      addStageBtn.addEventListener('click', () => {
        const nextIdx = draft.stages.length;
        const defaultRev = snapshot?.roles?.review?.principal_id || '';
        draft.stages.push({
          title: `단계 ${nextIdx + 1}`,
          assignee_id: agents[nextIdx % Math.max(1, agents.length)]?.id || '',
          reviewer_id: defaultRev,
          depends_on: [`#${nextIdx}`],
          owner_gate: false
        });
        renderPanel();
      });
      form.append(addStageBtn);
    }

    const submitBtn = el('button', 'wr-btn primary full', '방 계획 한 번에 제출');
    submitBtn.type = 'submit'; submitBtn.disabled = isOffline();
    form.append(submitBtn);
    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      const kindVal = isLead ? (snapshot.lead?.delegated_policy?.allowed_task_kinds?.[0] || 'build') : 'build';
      const activeStages = draft.stages.map((s, idx) => ({ ...s, origRef: `#${idx + 1}` })).filter(s => s.title.trim());
      const refMap = new Map(activeStages.map((s, i) => [s.origRef, `#${i + 1}`]));
      const tasks = activeStages.map((s, i) => {
        const rev = s.reviewer_id && s.reviewer_id !== s.assignee_id ? s.reviewer_id : null;
        const deps = (s.depends_on || []).map(d => refMap.get(d)).filter(Boolean);
        return {
          ref: `#${i + 1}`,
          title: s.title.trim(),
          kind: kindVal,
          assignee_id: s.assignee_id,
          reviewer_id: rev,
          ...(deps.length ? { depends_on: deps } : {}),
          ...(isOwner && s.owner_gate ? { stage_approval_mode: 'owner_gate' } : {})
        };
      });
      if (!tasks.length) { toast('최소 1개 단계 제목을 입력하세요.'); return; }
      const res = await mutate(`plan-${threadId}`, `/threads/${encodeURIComponent(threadId)}/plan`, { text: draft.text.trim(), tasks }, '방 일괄 계획을 제출했습니다.');
      if (res?.tasks?.[0]) {
        planDrafts.delete(threadId);
        selectedTaskId = res.tasks[0].id;
        showPlanForm = false;
        render();
      }
    });
    card.append(form);
    container.append(card);
  }

  function renderPanel() {
    const mobile = isMobileViewport();
    const host = mobile && refs.managePane ? refs.managePane : refs.panel;
    const otherHost = mobile && refs.managePane ? refs.panel : refs.managePane;
    if (otherHost) otherHost.replaceChildren();
    if (!host) return;
    host.replaceChildren();
    if (!snapshot) return;
    const tasks = snapshot.tasks || [];
    const viewer = snapshot.viewer || {};
    const me = getMe();
    const isOwner = Boolean(viewer.is_owner);
    const isLead = Boolean(viewer.is_lead);
    const offline = isOffline();

    const head = el('div', 'wr-panel-head');
    const headLeft = el('div', '');
    headLeft.style.display = 'inline-flex'; headLeft.style.alignItems = 'center'; headLeft.style.gap = '8px';
    headLeft.append(el('h2', '', '작업 관리'), el('span', 'wr-badge muted', `${tasks.length}단계`));
    head.append(headLeft);
    if (mobile) {
      const closeBtn = el('button', 'wr-btn wr-mobile-close-btn', '닫기');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', '다음 행동 닫고 팀 대화로 돌아가기');
      closeBtn.addEventListener('click', () => setTab('chat'));
      head.append(closeBtn);
    }
    host.append(head);

    if (conflictMessage) {
      const cCard = el('div', 'wr-card danger');
      cCard.append(el('h3', '', '동시 변경 충돌 (409)'), el('p', '', conflictMessage));
      const syncBtn = el('button', 'wr-btn primary', '최신 스냅샷 동기화');
      syncBtn.type = 'button';
      syncBtn.addEventListener('click', () => { conflictMessage = null; void load(threadId, threadKind, { force: true }); });
      cCard.append(syncBtn);
      host.append(cCard);
    }

    if (!tasks.length || showPlanForm) {
      renderPlanBuilder(host);
      if (tasks.length) {
        const backBtn = el('button', 'wr-btn full', '단계 관리로 돌아가기');
        backBtn.type = 'button'; backBtn.addEventListener('click', () => { showPlanForm = false; render(); });
        host.append(backBtn);
      }
      return;
    }

    const selected = getSelectedTask();
    if (selected) {
      const st = deriveWorkroomState(selected, pinnedReview);
      const card = el('section', `wr-card ${st.tone}`);
      const cHead = el('div', 'wr-panel-head');
      cHead.append(el('h3', '', `${selected.title} · ${nameOf(selected.assignee_id)}`), el('span', `wr-badge ${st.tone}`, `${st.icon} ${st.label}`));
      card.append(cHead);

      // Parallel progress summary if part of fan-in
      const fanIn = (snapshot.parallel_progress || []).find(p => p.join_task_id === selected.id || p.passed_task_ids.includes(selected.id) || p.pending_task_ids.includes(selected.id));
      if (fanIn) card.append(el('span', 'wr-badge warn', `병렬 진행: ${fanIn.label} (통과 분기 보존)`));

      // State-specific guidance & real API actions
      const actions = el('div', 'wr-actions');
      const isReviewer = me && selected.reviewer_id === me.id;
      const isProxyTarget = (snapshot.proxy_agents || []).includes(selected.assignee_id);

      if (st.key === 'evidence_held') {
        card.append(el('p', '', `필수 선행 인계 근거의 열람 권한이 상실되었거나 해시가 일치하지 않아 실행을 보류했습니다(${localizeHoldReason(selected.handoff_hold_reason)}). 근거 권한 복구 전까지 시작·재개할 수 없습니다.`));
        const recheckEv = el('button', 'wr-btn primary full', '근거·체크포인트 다시 대조');
        recheckEv.type = 'button'; recheckEv.disabled = offline;
        recheckEv.addEventListener('click', () => void verifyCheckpointFromServer(selected));
        actions.append(recheckEv);
      } else if (st.key === 'wake_waiting') {
        const rec = selected.execution_record || {};
        card.append(el('p', '', `실행기 기상 요청 후 5분 준비 기한 내에서 준비 신호를 기다리고 있습니다. 기한 만료 전 중복 기상이나 기한 연장을 수행하지 않습니다.`));
        card.append(el('span', 'wr-muted', `기상 기한: ${rec.deadline_at ? new Date(rec.deadline_at).toLocaleTimeString('ko-KR') : '-'} · 배정: ${rec.assignment_id ? '발급됨' : '대기'} · 수령 확인: ${rec.receipt_confirmed_at ? '완료' : '미확인'}`));
        const checkBtn = el('button', 'wr-btn primary full', '실행 기록 조회·대조');
        checkBtn.type = 'button'; checkBtn.disabled = offline;
        checkBtn.addEventListener('click', () => void inspectExecutionRecord(selected));
        actions.append(checkBtn);
        if (isOwner && rec.latest_wake_id) {
          const cancelWake = el('button', 'wr-btn danger', '진행 중 기상 예약 취소');
          cancelWake.type = 'button'; cancelWake.disabled = offline;
          cancelWake.addEventListener('click', () => void mutate(`wake-cancel-${rec.latest_wake_id}-${selected.id}`, `/wake-requests/${encodeURIComponent(rec.latest_wake_id)}/cancel`, { task_id: selected.id }, '진행 중인 기상 예약을 취소했습니다.'));
          actions.append(cancelWake);
        }
      } else if (st.key === 'receipt_pending') {
        const rec = selected.execution_record || {};
        card.append(el('p', '', '기상·예약 또는 본문 조회 이후 실제 수령·시작 여부가 확인되지 않았습니다. 중복 시작 없이 실행 기록과 기상 영수증을 대조해 확인 대기를 유지합니다.'));
        card.append(el('span', 'wr-muted', `기상 상태: ${localizeWakeState(rec.latest_wake_state)} · 사유: ${localizeWakeReason(rec.latest_wake_reason)} · 본문 조회: ${rec.payload_fetched_at ? '기록됨' : '미기록'} · 시작 수령: ${rec.receipt_confirmed_at ? '확인됨' : '미확인'}`));
        const recheck = el('button', 'wr-btn primary full', '실행 기록 조회·대조');
        recheck.type = 'button'; recheck.disabled = offline;
        recheck.addEventListener('click', () => void inspectExecutionRecord(selected));
        actions.append(recheck);
        if (isOwner && rec.latest_wake_id) {
          const cancelWake = el('button', 'wr-btn danger', '미확인 예약 취소');
          cancelWake.type = 'button'; cancelWake.disabled = offline;
          cancelWake.addEventListener('click', () => void mutate(`wake-cancel-${rec.latest_wake_id}-${selected.id}`, `/wake-requests/${encodeURIComponent(rec.latest_wake_id)}/cancel`, { task_id: selected.id }, '미확인 기상 예약을 취소했습니다.'));
          actions.append(cancelWake);
        }
      } else if (st.key === 'runner_ready') {
        card.append(el('p', '', '실행기가 깨어나 작업을 수령할 준비가 되었습니다. 수령 후 진행 상태가 자동으로 반영됩니다.'));
      } else if (st.key === 'limit_paused') {
        card.append(el('p', '', `공급자 한도(${localizeAvailabilityReason(selected.assignee_availability?.reason)})로 중단되었습니다. 기존 실행권은 폐기되었으며 기상 만료 횟수에 포함되지 않고 자동 재배정하지 않습니다.`));
        if (isOwner) {
          const recoverBtn = el('button', 'wr-btn ok full', '사용 가능으로 복구');
          recoverBtn.type = 'button'; recoverBtn.disabled = offline;
          recoverBtn.addEventListener('click', () => void mutate(`avail-recover-${selected.assignee_id}`, `/agent-availability/${encodeURIComponent(selected.assignee_id)}`, { state: 'available', reason: '소유자 한도 복구' }, '담당자 가용 상태를 사용 가능으로 복구했습니다.', 'PUT'));
          actions.append(recoverBtn);
        }
        if (selected.assignee_availability?.reason) {
          const tech = el('div', 'wr-tech');
          const det = document.createElement('details');
          det.append(el('summary', '', '상세 기록'), el('pre', '', `reason=${selected.assignee_availability.reason}`));
          tech.append(det);
          card.append(tech);
        }
      } else if (st.key === 'wake_expired') {
        if ((st.consecutiveExpired || 0) >= 2) {
          card.append(el('p', '', `같은 머신에서 서로 다른 기상 요청이 연속 ${st.consecutiveExpired}회 만료되었습니다. 자동 재배정은 수행하지 않습니다.`));
          const guide = el('button', 'wr-btn warn full', '집 PC 수동 켜기 안내');
          guide.type = 'button';
          guide.addEventListener('click', () => toast('집 PC 전원과 WSL 실행기를 직접 켠 뒤 준비 상태를 확인하거나 다른 담당자로 재배정하세요.'));
          actions.append(guide);
        } else {
          card.append(el('p', '', '5분 기상 기한이 만료되었습니다. 연장이나 자동 재배정 없이 다시 깨우기 또는 재배정을 선택하세요.'));
          if (isOwner) {
            const wakeBtn = el('button', 'wr-btn primary', '다시 깨우기');
            wakeBtn.type = 'button'; wakeBtn.disabled = offline;
            wakeBtn.addEventListener('click', () => void mutate(`wake-${selected.id}`, `/agents/${encodeURIComponent(selected.assignee_id)}/wake-requests`, { task_id: selected.id }, '새 기상 요청을 보냈습니다.'));
            actions.append(wakeBtn);
          }
        }
      } else if (st.key === 'needs_inspection') {
        card.append(el('p', '', '외부 실행 결과가 불명확하거나 시작 후 보고가 중단되어 자동 재시도를 격리했습니다. 같은 방의 다른 독립 작업은 막히지 않고 계속 진행됩니다.'));
        const activeLease = (selected.effect_leases || []).find(l => l.state === 'started' || l.state === 'unknown');
        if (activeLease) {
          card.append(el('span', 'wr-badge danger', `체크포인트 격리 · 보유자: ${nameOf(activeLease.holder_id)} (${activeLease.state === 'started' ? '시작 후 단절' : '결과 불명'})`));
        }
        if (isOwner) {
          const draft = inspectDrafts.get(selected.id) || { note: '', safe_to_retry: false };
          inspectDrafts.set(selected.id, draft);
          const noteField = el('label', 'wr-field', '확인 근거 메모 (필수)');
          const noteInput = document.createElement('textarea'); noteInput.placeholder = '외부 시스템 확인 근거를 입력하세요.';
          noteInput.value = draft.note;
          noteInput.addEventListener('input', () => { draft.note = noteInput.value; });
          noteField.append(noteInput);
          const safeCheckLabel = el('label', 'wr-check');
          const safeCheck = document.createElement('input'); safeCheck.type = 'checkbox';
          safeCheck.checked = draft.safe_to_retry;
          safeCheck.addEventListener('change', () => { draft.safe_to_retry = safeCheck.checked; });
          safeCheckLabel.append(safeCheck, el('span', '', '이전 효과가 미적용이거나 재실행 안전 확인됨 (새 시도용)'));
          card.append(noteField, safeCheckLabel);
          for (const [dec, label, cls] of [['confirm_done', '완료 확정', 'ok'], ['new_attempt', '새 시도', 'warn'], ['stop_close', '중단 마감', 'danger']]) {
            const b = el('button', `wr-btn ${cls}`, label);
            b.type = 'button'; b.disabled = offline;
            b.addEventListener('click', async () => {
              const note = noteInput.value.trim();
              if (!note) { toast('확인 근거 메모를 입력하세요.'); return; }
              if (dec === 'new_attempt' && !safeCheck.checked) { toast('새 시도는 안전 확인 체크가 필요합니다.'); return; }
              const res = await mutate(`inspect-${selected.id}-${dec}`, `/tasks/${encodeURIComponent(selected.id)}/inspection/resolve`, {
                decision: dec, note, safe_to_retry: dec === 'new_attempt' ? true : undefined, expected_version: selected.version, expected_attempt: selected.attempt
              }, `외부 실행 점검을 처리했습니다(${label}).`);
              if (res) inspectDrafts.delete(selected.id);
            });
            actions.append(b);
          }
        } else {
          card.append(el('span', 'wr-muted', '소유자만 확인 필요 상태를 확정·재시도·중단할 수 있습니다.'));
        }
      } else if (selected.status === 'awaiting_approval') {
        const pendingApr = (selected.approvals || []).find(a => a.status === 'pending');
        card.append(el('p', '', pendingApr ? `외부 실행 승인 요청: ${pendingApr.reason} (${pendingApr.target || pendingApr.category})` : '외부 실행 소유자 승인을 기다리고 있습니다.'));
        if (isOwner && pendingApr) {
          const okBtn = el('button', 'wr-btn ok', '승인 (실행대기)');
          const noBtn = el('button', 'wr-btn danger', '거절');
          okBtn.type = 'button'; noBtn.type = 'button'; okBtn.disabled = offline; noBtn.disabled = offline;
          okBtn.addEventListener('click', () => void mutate(`apr-${pendingApr.id}-ok`, `/approvals/${encodeURIComponent(pendingApr.id)}/decision`, { decision: 'approve', note: '소유자 승인', expected_version: selected.version }, '외부 실행을 승인했습니다(승인됨 · 실행대기).'));
          noBtn.addEventListener('click', () => void mutate(`apr-${pendingApr.id}-no`, `/approvals/${encodeURIComponent(pendingApr.id)}/decision`, { decision: 'reject', note: '소유자 거절', expected_version: selected.version }, '외부 실행을 거절했습니다.'));
          actions.append(okBtn, noBtn);
        }
      } else if (selected.status === 'in_review') {
        const activeSub = (selected.submissions || []).find(s => s.id === selected.active_submission_id) || (selected.submissions || []).at(-1);
        if (st.key === 'review_changed') {
          card.append(el('p', '', `고정된 검토 버전(v${pinnedReview.attempt}) 이후 새 제출(v${selected.attempt})이 도착했습니다. 최신 버전을 불러온 뒤 판정하세요.`));
          const reloadBtn = el('button', 'wr-btn warn full', `최신 버전(v${selected.attempt}) 불러오기`);
          reloadBtn.type = 'button';
          reloadBtn.addEventListener('click', () => { pinReviewFor(selected); render(); toast(`최신 버전(v${selected.attempt})을 고정했습니다.`); });
          actions.append(reloadBtn);
        } else {
          if (!pinnedReview || pinnedReview.taskId !== selected.id) pinReviewFor(selected);
          card.append(el('p', '', `고정 검토 대상: v${selected.attempt} (${activeSub?.summary || selected.result_summary || ''})`));
          if (isReviewer) {
            card.append(el('span', 'wr-badge purple', '🔒 읽기 전용 검토자 (판정만 허용)'));
            const rDraft = reviewDrafts.get(selected.id) || { note: '' };
            reviewDrafts.set(selected.id, rDraft);
            const noteField = el('label', 'wr-field', '검토 의견 (반려 시 필수)');
            const noteInput = document.createElement('input'); noteInput.placeholder = '예: 운영 시간 근거 보강 필요';
            noteInput.value = rDraft.note;
            noteInput.addEventListener('input', () => { rDraft.note = noteInput.value; });
            noteField.append(noteInput);
            card.append(noteField);
            const appBtn = el('button', 'wr-btn ok', '통과 승인');
            const chgBtn = el('button', 'wr-btn warn', '보완 요청 (반려)');
            appBtn.type = 'button'; chgBtn.type = 'button'; appBtn.disabled = offline; chgBtn.disabled = offline;
            const sendReview = async decision => {
              const note = noteInput.value.trim();
              if (decision === 'changes' && !note) { toast('반려 사유를 입력하세요.'); return; }
              const res = await mutate(`rev-${selected.id}-${pinnedReview?.submissionId || selected.version}-${decision}`, `/tasks/${encodeURIComponent(selected.id)}/review`, {
                decision, note,
                expected_attempt: pinnedReview?.attempt ?? selected.attempt,
                expected_version: pinnedReview?.version ?? selected.version,
                ...(pinnedReview?.submissionId ? { submission_id: pinnedReview.submissionId } : {}),
                ...(pinnedReview?.evidenceHash ? { expected_evidence_hash: pinnedReview.evidenceHash } : {})
              }, decision === 'approve' ? '검토를 통과시켰습니다.' : '보완을 요청했습니다.');
              if (res) { reviewDrafts.delete(selected.id); pinnedReview = null; }
            };
            appBtn.addEventListener('click', () => void sendReview('approve'));
            chgBtn.addEventListener('click', () => void sendReview('changes'));
            actions.append(appBtn, chgBtn);
          } else {
            card.append(el('span', 'wr-muted', `검토자(${nameOf(selected.reviewer_id)})의 판정을 기다리고 있습니다.`));
          }
        }
      } else if (selected.status === 'done' && selected.stage_approval_mode === 'owner_gate' && isOwner) {
        card.append(el('p', '', '선택적 내부 단계 승인(A06)이 켜져 있습니다. 확인 후 다음 단계 인계를 열 수 있습니다.'));
        const gateBtn = el('button', 'wr-btn ok full', '내부 단계 인계 승인');
        gateBtn.type = 'button'; gateBtn.disabled = offline;
        gateBtn.addEventListener('click', () => void mutate(`gate-${selected.id}`, `/tasks/${encodeURIComponent(selected.id)}/stage-approve`, { note: '소유자 내부 단계 확인' }, '다음 단계 인계를 승인했습니다.'));
        actions.append(gateBtn);
      } else {
        const aprApproved = (selected.approvals || []).find(a => a.card_state === 'approved' && a.effect_state === 'not_reported');
        if (aprApproved) {
          card.append(el('span', 'wr-badge ok', `승인됨 · 실행대기 (승인자: ${nameOf(aprApproved.decided_by)})`));
        }
        card.append(el('p', '', selected.description || '선택한 단계의 서버 확정 상태입니다.'));
      }

      // Inline verified execution record check result (A11/A12): natural-Korean summary visible by default, raw IDs/logs collapsed
      const execCheck = executionRecordChecks.get(selected.id);
      if (execCheck) {
        const summaryBadge = el('span', `wr-badge ${execCheck.tone || 'sky'}`, execCheck.humanSummary || '실행 기록을 대조했습니다.');
        summaryBadge.dataset.wrExecSummary = 'true';
        card.append(summaryBadge);
        const box = el('div', 'wr-tech');
        const det = document.createElement('details');
        det.open = false;
        det.dataset.wrExecDetails = 'true';
        det.append(
          el('summary', '', `상세 기록 보기 (${new Date(execCheck.checkedAt).toLocaleTimeString('ko-KR')})`),
          el('pre', '', execCheck.summaryText)
        );
        box.append(det);
        card.append(box);
      }

      // Checkpoint recovery & confirmed incoming handoff summary + dedicated A22 checkpoint sheet
      if (selected.handoffs?.length) {
        const confirmedCount = selected.handoffs.filter(h => !h.stage_approval_required || h.stage_approved_at).length;
        card.append(el('span', 'wr-badge ok', `체크포인트 인계 근거 ${confirmedCount}/${selected.handoffs.length}건 확인됨`));
      }
      const cpToggle = el('button', 'wr-btn full', showCheckpointSheet ? '서버 체크포인트 시트 닫기' : '서버 체크포인트 확인 · 재개');
      cpToggle.type = 'button';
      cpToggle.dataset.wrCheckpointToggle = 'true';
      cpToggle.addEventListener('click', () => { showCheckpointSheet = !showCheckpointSheet; render(); });
      card.append(cpToggle);
      if (showCheckpointSheet) {
        const cp = computeWorkroomCheckpointView(snapshot);
        const cpSheet = el('section', 'wr-card');
        cpSheet.dataset.wrCheckpointSheet = 'true';
        cpSheet.append(el('h3', '', '서버 체크포인트 대조 (A22)'));
        cpSheet.append(el('p', 'wr-muted', `통과 보존 ${cp.passed.length}건 · 중단/일시정지 유지 ${cp.stopped.length}건 · 불일치/보류 ${cp.held.length}건 · 미완료 재개 후보 ${cp.resumable.length}건`));
        if (cp.passed.length) {
          cpSheet.append(el('span', 'wr-badge ok', `통과 분기 보존: ${cp.passed.map(x => x.title).join(', ')}`));
        }
        if (cp.stopped.length) {
          cpSheet.append(el('span', 'wr-badge muted', `중단·일시정지 유지: ${cp.stopped.map(x => `${x.title}(${x.status === 'paused' ? '일시정지' : '중단'})`).join(', ')}`));
        }
        if (cp.held.length) {
          cpSheet.append(el('span', 'wr-badge danger', `불일치·보류 경로: ${cp.held.map(x => `${x.title}(${x.reason})`).join(', ')}`));
        }
        const cpActs = el('div', 'wr-actions');
        const selectedCandidate = cp.resumable.find(c => c.id === selected.id) || cp.resumable[0] || null;
        const cpTarget = selectedCandidate || selected;
        const cpCheck = cpTarget ? checkpointVerification.get(cpTarget.id) : null;
        const resumeVerified = Boolean(
          cpCheck
          && cpCheck.ok === true
          && !cpCheck.held
          && selectedCandidate
          && cpCheck.version === selectedCandidate.version
          && (cpCheck.assignmentId ?? null) === (selectedCandidate.active_assignment_id ?? null)
        );
        const reverifyBtn = el('button', 'wr-btn', '서버 체크포인트 다시 대조');
        reverifyBtn.type = 'button'; reverifyBtn.disabled = offline;
        reverifyBtn.dataset.wrCheckpointVerify = 'true';
        reverifyBtn.addEventListener('click', () => void verifyCheckpointFromServer(cpTarget));
        cpActs.append(reverifyBtn);
        if (selectedCandidate) {
          const isAssigneeForCand = me && selectedCandidate.assignee_id === me.id;
          if (isAssigneeForCand && selectedCandidate.status === 'assigned') {
            const resumeStageBtn = el('button', 'wr-btn ok', `미완료 단계 재개 (${selectedCandidate.title})`);
            resumeStageBtn.type = 'button'; resumeStageBtn.disabled = offline || !resumeVerified;
            resumeStageBtn.dataset.wrCheckpointResume = selectedCandidate.id;
            if (!resumeVerified) resumeStageBtn.title = '서버 체크포인트 다시 대조 통과 후 재개할 수 있습니다.';
            resumeStageBtn.addEventListener('click', () => {
              if (!resumeVerified) return;
              void mutate(
                `cp-resume-${selectedCandidate.id}-${selectedCandidate.active_assignment_id || selectedCandidate.version}`,
                `/tasks/${encodeURIComponent(selectedCandidate.id)}/start`,
                {
                  assignment_id: selectedCandidate.active_assignment_id || undefined,
                  expected_version: selectedCandidate.version,
                  expected_attempt: selectedCandidate.attempt
                },
                `체크포인트 대조 후 미완료 단계(${selectedCandidate.title})를 재개했습니다.`
              );
            });
            cpActs.append(resumeStageBtn);
          } else if (isOwner && selectedCandidate.status === 'assigned') {
            const wakeResumeBtn = el('button', 'wr-btn ok', `미완료 단계 기상·재개 (${selectedCandidate.title})`);
            wakeResumeBtn.type = 'button'; wakeResumeBtn.disabled = offline || !resumeVerified;
            wakeResumeBtn.dataset.wrCheckpointResume = selectedCandidate.id;
            if (!resumeVerified) wakeResumeBtn.title = '서버 체크포인트 다시 대조 통과 후 재개할 수 있습니다.';
            wakeResumeBtn.addEventListener('click', () => {
              if (!resumeVerified) return;
              void mutate(
                `cp-wake-${selectedCandidate.id}-${selectedCandidate.active_assignment_id || selectedCandidate.version}`,
                `/agents/${encodeURIComponent(selectedCandidate.assignee_id)}/wake-requests`,
                { task_id: selectedCandidate.id },
                `체크포인트 대조 후 미완료 단계(${selectedCandidate.title}) 기상을 요청했습니다.`
              );
            });
            cpActs.append(wakeResumeBtn);
          } else {
            cpSheet.append(el('span', 'wr-muted', `재개 가능 미완료 단계: ${selectedCandidate.title} (${selectedCandidate.status === 'in_progress' ? '이미 진행 중' : '담당자/소유자 확인 필요'})`));
          }
          if (!cpCheck) {
            cpSheet.append(el('span', 'wr-muted', '재개 전에 서버 체크포인트 다시 대조를 통과해야 합니다.'));
          }
        } else {
          cpSheet.append(el('span', 'wr-muted', '현재 체크포인트에서 바로 재개할 미완료 단계가 없습니다.'));
        }
        if (cpCheck) {
          const cpStatusBadge = el('span', `wr-badge ${cpCheck.ok && !cpCheck.held ? 'ok' : 'danger'}`, cpCheck.summary);
          cpStatusBadge.dataset.wrCpStatus = 'true';
          cpSheet.append(cpStatusBadge);
        }
        cpSheet.append(cpActs);
        card.append(cpSheet);
      }

      // A18: Unlinked proxy manual submission (owner-only; locked for Lead/members)
      if (isProxyTarget && ['assigned', 'in_progress'].includes(selected.status)) {
        const proxyBox = el('div', 'wr-card purple');
        proxyBox.append(el('h3', '', '비연동 수동 답변 등록 (소유자 전용)'));
        if (isOwner) {
          const pDraft = proxyDrafts.get(selected.id) || { summary: '' };
          proxyDrafts.set(selected.id, pDraft);
          const sumField = el('label', 'wr-field', '수동 결과 요약');
          const sumInput = document.createElement('textarea'); sumInput.placeholder = '비연동 에이전트의 회신 내용을 입력하세요.';
          sumInput.value = pDraft.summary;
          sumInput.addEventListener('input', () => { pDraft.summary = sumInput.value; });
          sumField.append(sumInput);
          const regBtn = el('button', 'wr-btn primary full', '소유자 대리 등록 (실제 등록자 기록)');
          regBtn.type = 'button'; regBtn.disabled = offline;
          regBtn.addEventListener('click', async () => {
            const summary = sumInput.value.trim();
            if (!summary) { toast('결과 요약을 입력하세요.'); return; }
            if (selected.status === 'assigned') {
              const started = await mutate(`proxy-start-${selected.id}`, `/tasks/${encodeURIComponent(selected.id)}/start`, { on_behalf_of: selected.assignee_id });
              if (!started) return;
            }
            const res = await mutate(`proxy-sub-${selected.id}`, `/tasks/${encodeURIComponent(selected.id)}/submit`, { summary, on_behalf_of: selected.assignee_id }, '소유자 대리 등록을 저장했습니다(실제 등록자: 소유자).');
            if (res) proxyDrafts.delete(selected.id);
          });
          proxyBox.append(sumField, regBtn);
        } else {
          proxyBox.append(el('p', 'wr-muted', '🔒 소유자만 허용됩니다. 방 팀장과 일반 멤버는 비연동 수동 답변을 등록할 수 없습니다.'));
        }
        card.append(proxyBox);
      }

      // Safe manual reassign (Owner or Lead, blocked when needs_inspection or reviewer)
      if ((isOwner || isLead) && !isReviewer && !['done', 'cancelled', 'paused', 'awaiting_approval'].includes(selected.status) && st.key !== 'needs_inspection') {
        const candidates = (snapshot.members || []).filter(m => m.active && m.kind === 'agent' && m.id !== selected.assignee_id && m.id !== selected.reviewer_id);
        if (candidates.length) {
          const reRow = el('div', 'wr-actions');
          const sel = document.createElement('select');
          sel.style.flex = '1'; sel.style.minHeight = '44px'; sel.style.background = '#141720'; sel.style.border = '1px solid var(--wr-line)'; sel.style.borderRadius = '8px'; sel.style.padding = '0 8px';
          for (const c of candidates) { const o = document.createElement('option'); o.value = c.id; o.textContent = c.name; sel.append(o); }
          const reBtn = el('button', 'wr-btn', '다른 담당자로 재배정');
          reBtn.type = 'button'; reBtn.disabled = offline;
          reBtn.addEventListener('click', () => void mutate(`reassign-${selected.id}-${sel.value}`, `/tasks/${encodeURIComponent(selected.id)}/reassign`, { assignee_id: sel.value, expected_version: selected.version, note: '작업방 수동 재배정' }, '담당자를 재배정했습니다.'));
          reRow.append(sel, reBtn);
          card.append(reRow);
        }
      }

      if (isOwner && !['done', 'cancelled'].includes(selected.status)) {
        const ctrl = el('div', 'wr-actions');
        if (selected.status === 'paused') {
          const rBtn = el('button', 'wr-btn ok', '재개'); rBtn.type = 'button'; rBtn.disabled = offline;
          rBtn.addEventListener('click', () => void mutate(`resume-${selected.id}`, `/tasks/${encodeURIComponent(selected.id)}/resume`, { expected_version: selected.version }, '작업을 재개했습니다.'));
          ctrl.append(rBtn);
        } else {
          const pBtn = el('button', 'wr-btn', '⏸ 일시 정지'); pBtn.type = 'button'; pBtn.disabled = offline;
          pBtn.addEventListener('click', () => void mutate(`pause-${selected.id}`, `/tasks/${encodeURIComponent(selected.id)}/pause`, { expected_version: selected.version }, '작업을 일시 정지했습니다.'));
          ctrl.append(pBtn);
        }
        const stopBtn = el('button', 'wr-btn danger', '■ 작업 중단'); stopBtn.type = 'button'; stopBtn.disabled = offline;
        stopBtn.addEventListener('click', () => void mutate(`cancel-${selected.id}`, `/tasks/${encodeURIComponent(selected.id)}/cancel`, { expected_version: selected.version }, '작업을 중단했습니다.'));
        ctrl.append(stopBtn);
        actions.append(ctrl);
      }

      if (actions.childNodes.length) card.append(actions);
      host.append(card);
    }

    // Compact stage list
    const listWrap = el('section', 'wr-step-list');
    listWrap.append(el('span', 'wr-muted', '작업 단계 (클릭해 선택)'));
    for (const task of tasks) {
      const st = deriveWorkroomState(task, pinnedReview);
      const row = el('button', `wr-step-row${task.id === selectedTaskId ? ' selected' : ''}`);
      row.type = 'button';
      const left = el('span', '', '');
      left.style.display = 'inline-flex'; left.style.alignItems = 'center'; left.style.gap = '7px';
      left.append(el('span', `wr-dot ${st.tone}`), el('strong', '', task.title));
      row.append(left, el('span', 'wr-muted', `${nameOf(task.assignee_id)} ›`));
      row.addEventListener('click', () => {
        selectedTaskId = task.id;
        if (!pinnedReview || pinnedReview.taskId !== task.id) pinReviewFor(task);
        render();
      });
      listWrap.append(row);
    }
    host.append(listWrap);

    // Lead delegation summary (shown only when server provides it — owner or Lead)
    if (snapshot.lead?.delegated_policy) {
      const pol = snapshot.lead.delegated_policy;
      const pCard = el('div', 'wr-card');
      const localizedKinds = (pol.allowed_task_kinds || []).map(localizeTaskKind).join(', ');
      pCard.append(
        el('strong', '', `팀장 위임: ${nameOf(snapshot.lead.principal_id)}`),
        el('span', 'wr-muted', `허용 종류: ${localizedKinds} · 남은 배정: ${pol.assignment_quota.remaining}/${pol.assignment_quota.limit}`),
        el('span', 'wr-muted', '소유자 전용(역할·머신·외부 승인·비연동 수동 답변)은 잠금됩니다.')
      );
      const tech = el('div', 'wr-tech');
      const det = document.createElement('details');
      det.append(el('summary', '', '위임 상세'), el('pre', '', `allowed_task_kinds=${JSON.stringify(pol.allowed_task_kinds || [])}\nreset_period=${pol.assignment_quota?.reset_period ?? '-'}`));
      tech.append(det);
      pCard.append(tech);
      host.append(pCard);
    }

    if (isOwner || isLead) {
      const newPlanBtn = el('button', 'wr-btn full', '+ 새 방 일괄 계획');
      newPlanBtn.type = 'button'; newPlanBtn.disabled = offline;
      newPlanBtn.addEventListener('click', () => { showPlanForm = true; render(); });
      host.append(newPlanBtn);
    }
  }

  function renderMobileAlert() {
    if (!refs.mobileAlert) return;
    refs.mobileAlert.replaceChildren();
    const alert = getTopAlert();
    if (!alert) { refs.mobileAlert.hidden = true; return; }
    refs.mobileAlert.className = `workroom-mobile-alert ${alert.tone}`;
    refs.mobileAlert.append(el('span', '', alert.text));
    const btn = el('button', 'wr-btn', alert.btn);
    btn.type = 'button'; btn.style.minHeight = '44px'; btn.style.padding = '4px 10px';
    btn.addEventListener('click', alert.onClick);
    refs.mobileAlert.append(btn);
    refs.mobileAlert.hidden = activeTab === 'manage';
  }

  function render() {
    renderVisibility();
    if (!threadId || threadKind !== 'group') return;
    renderPipeline();
    renderArtifacts();
    renderActivity();
    renderPanel();
    renderMobileAlert();
    if (refs.artifactCount) refs.artifactCount.textContent = String((snapshot?.tasks || []).reduce((n, t) => n + (t.submissions?.length || 0), 0));
    if (refs.activityCount) refs.activityCount.textContent = String((snapshot?.activity?.length || 0) + (snapshot?.stale_audits?.length || 0));
  }

  function computeWorkroomCheckpointView(snap) {
    const list = snap?.tasks || [];
    const byId = new Map(list.map(t => [t.id, t]));
    const passed = [];
    const stopped = [];
    const held = [];
    const resumable = [];
    for (const t of list) {
      if (t.status === 'done') { passed.push(t); continue; }
      if (t.status === 'paused' || t.status === 'cancelled') { stopped.push(t); continue; }
      if (t.workroom_status === 'needs_inspection' || t.inspection_status === 'needs_inspection' || (t.effect_leases || []).some(l => l.state === 'started' || l.state === 'unknown')) {
        held.push({ ...t, reason: '외부 실행 점검 보류' });
        continue;
      }
      if (t.handoff_held || t.workroom_status === 'evidence_held') {
        held.push({ ...t, reason: t.handoff_hold_reason || '인계 근거 권한/해시 보류' });
        continue;
      }
      let depBlocked = false;
      let depMismatch = null;
      for (const depId of t.depends_on || []) {
        const dep = byId.get(depId);
        if (!dep || dep.status !== 'done') { depBlocked = true; break; }
        const h = (t.handoffs || []).find(item => item.from_task_id === depId);
        if (dep.stage_approval_mode === 'owner_gate' && (!h || !h.stage_approved_at)) { depBlocked = true; break; }
        if (!h && ((dep.submissions || []).length > 0 || dep.active_submission_id)) { depMismatch = '확정 인계 누락'; break; }
        if (h) {
          const depSub = (dep.submissions || []).find(s => s.id === h.from_submission_id);
          if (!depSub) { depMismatch = '선행 제출 리비전 누락'; break; }
          if (depSub.evidence_hash !== h.evidence_hash) { depMismatch = '근거 해시 불일치'; break; }
        }
      }
      if (depMismatch) { held.push({ ...t, reason: depMismatch }); continue; }
      if (!depBlocked && (t.status === 'assigned' || t.status === 'in_progress')) {
        resumable.push(t);
      }
    }
    return { passed, stopped, held, resumable };
  }

  async function inspectExecutionRecord(task) {
    if (!task) return;
    const me = getMe();
    const isOwner = me?.kind === 'owner';
    try {
      const [detail, wakeData] = await Promise.all([
        api(`/tasks/${encodeURIComponent(task.id)}`),
        isOwner ? api(`/agents/${encodeURIComponent(task.assignee_id)}/wake-requests`).catch(() => null) : Promise.resolve(null)
      ]);
      const asg = detail?.active_assignment || null;
      const currentAsgId = asg?.id || detail?.task?.active_assignment_id || task.active_assignment_id || null;
      const currentAsgCreatedAt = asg?.created_at || null;
      const currentAssigneeId = detail?.task?.assignee_id || task.assignee_id || null;
      const latestWake = (wakeData?.items || []).find(w =>
        (w.task_id === task.id || (w.task_links || []).some(l => l.task_id === task.id))
        && (!currentAssigneeId || !w.principal_id || w.principal_id === currentAssigneeId)
        && (!currentAsgCreatedAt || !w.created_at || w.created_at >= currentAsgCreatedAt)
        && !(currentAsgCreatedAt && w.state === 'cancelled' && w.created_at <= currentAsgCreatedAt)
      ) || null;
      const startedEv = (detail?.events || []).findLast(e => {
        if (e.kind !== 'started') return false;
        const evAsgId = e.data?.assignment_id || null;
        if (currentAsgId) {
          if (evAsgId) return evAsgId === currentAsgId;
          return Boolean(currentAsgCreatedAt && e.created_at && e.created_at >= currentAsgCreatedAt);
        }
        return true;
      });
      const lines = [
        `task=${task.id} status=${detail?.task?.status ?? task.status} version=${detail?.task?.version ?? task.version}`,
        `assignment=${asg?.id ?? '-'} state=${asg?.state ?? '-'} fetched=${asg?.payload_fetched_at ?? 'none'} confirmed=${asg?.receipt_confirmed_at ?? 'none'}`,
        `started_event=${startedEv ? `${startedEv.seq}@${startedEv.created_at}` : 'none'}`,
        ...(latestWake ? [`wake=${latestWake.id} state=${latestWake.state} reason=${latestWake.reason ?? '-'} attempts=${latestWake.dispatch_attempts ?? 0} http=${latestWake.last_http_status ?? '-'} deadline=${latestWake.deadline_at}`] : []),
        `verdict=${asg?.receipt_confirmed_at || startedEv ? '수령·시작 기록 확인됨' : '시작 영수증 미확인 (중복 시작 보류)'}`
      ];
      const confirmed = Boolean(asg?.receipt_confirmed_at || startedEv);
      const checkedTime = new Date().toLocaleTimeString('ko-KR');
      const wakeStateKo = latestWake ? localizeWakeState(latestWake.state) : localizeWakeState(task.execution_record?.latest_wake_state);
      const wakeReasonKo = latestWake?.reason ? localizeWakeReason(latestWake.reason) : localizeWakeReason(task.execution_record?.latest_wake_reason);
      const humanSummary = confirmed
        ? `대조 결과 (${checkedTime}): 수령·시작 기록이 확인되었습니다 (${wakeStateKo}).`
        : `대조 결과 (${checkedTime}): 시작 영수증 미확인 · ${wakeStateKo}(${wakeReasonKo}) · 중복 시작 없이 확인 대기 유지`;
      executionRecordChecks.set(task.id, {
        checkedAt: new Date().toISOString(),
        detail,
        wakes: wakeData,
        tone: confirmed ? 'ok' : 'sky',
        humanSummary,
        summaryText: lines.join('\n')
      });
      await load(threadId, threadKind, { force: true });
      toast('실행 기록과 기상 영수증을 대조했습니다.');
    } catch (err) {
      const checkedTime = new Date().toLocaleTimeString('ko-KR');
      executionRecordChecks.set(task.id, {
        checkedAt: new Date().toISOString(),
        detail: null,
        wakes: null,
        tone: 'warn',
        humanSummary: `대조 결과 (${checkedTime}): 실행 기록 대조에 실패해 중복 시작 없이 보류를 유지합니다.`,
        summaryText: `실행 기록 대조 실패: ${err?.message || '알 수 없는 오류'}`
      });
      render();
      toast('실행 기록 대조에 실패했습니다. 중복 시작 없이 보류를 유지합니다.');
    }
  }

  async function verifyCheckpointFromServer(task) {
    if (!task) return;
    const me = getMe();
    try {
      await load(threadId, threadKind, { full: true, force: true });
      const freshTask = (snapshot?.tasks || []).find(t => t.id === task.id) || task;
      if (me && (me.kind === 'owner' || freshTask.assignee_id === me.id) && ['assigned', 'in_progress'].includes(freshTask.status)) {
        const asg = await api(`/tasks/${encodeURIComponent(freshTask.id)}/assignment`);
        const isHeld = Boolean(asg?.held);
        checkpointVerification.set(freshTask.id, {
          checkedAt: new Date().toISOString(),
          ok: true,
          held: isHeld,
          version: freshTask.version,
          assignmentId: freshTask.active_assignment_id ?? asg?.assignment?.id ?? null,
          summary: isHeld
            ? `서버 체크포인트 보류: ${localizeHoldReason(asg.hold_reason)}`
            : `서버 배정·인계 대조 통과 (${(asg?.handoffs || []).length}건 확인)`
        });
      }
    } catch (err) {
      checkpointVerification.set(task.id, {
        checkedAt: new Date().toISOString(),
        ok: false,
        held: true,
        version: task.version,
        assignmentId: task.active_assignment_id ?? null,
        summary: `서버 체크포인트 거부/보류: ${err?.message || '검증 실패'}`
      });
    } finally {
      render();
    }
  }

  async function load(id, kind, opts = {}) {
    if (id !== threadId) {
      threadId = id;
      threadKind = kind;
      snapshot = null;
      selectedTaskId = null;
      pinnedReview = null;
      conflictMessage = null;
      showPlanForm = false;
      showCheckpointSheet = false;
      executionRecordChecks.clear();
      checkpointVerification.clear();
      latestCursor = 0;
      latestSeqSeen = 0;
      maxVersionSeen = 0;
      taskVersionsSeen.clear();
      activeTab = 'chat';
      flowOpen = false;
    } else if (kind) {
      threadKind = kind;
    }
    if (!id || threadKind !== 'group') {
      renderVisibility();
      return;
    }
    const seq = ++loadSeq;
    try {
      const incremental = Boolean(snapshot && !opts.full && latestCursor > 0);
      const query = incremental ? `?after=${encodeURIComponent(String(latestCursor))}` : '';
      let data = await api(`/threads/${encodeURIComponent(id)}/workroom${query}`);
      if (seq !== loadSeq || id !== threadId) return;

      // Drain remaining tasks pages (>200 tasks) without silent truncation.
      let allTasks = [...(data.tasks || [])];
      let tasksMore = Boolean(data.tasks_has_more);
      let taskCursor = data.tasks_next_cursor || 0;
      let pageGuard = 0;
      while (tasksMore && taskCursor > 0 && pageGuard < 10) {
        pageGuard++;
        const nextPage = await api(`/threads/${encodeURIComponent(id)}/workroom?task_after=${encodeURIComponent(String(taskCursor))}&after=${encodeURIComponent(String(data.activity_cursor || 0))}`);
        if (seq !== loadSeq || id !== threadId) return;
        const byId = new Map(allTasks.map(t => [t.id, t]));
        for (const t of nextPage.tasks || []) byId.set(t.id, t);
        allTasks = [...byId.values()];
        tasksMore = Boolean(nextPage.tasks_has_more);
        taskCursor = nextPage.tasks_next_cursor || 0;
      }

      // Merge incremental activity & drain remaining activity pages (>200 events) without loss.
      const actMap = new Map((incremental && !data.full_snapshot ? (snapshot?.activity || []) : []).map(e => [e.seq, e]));
      for (const e of data.activity || []) actMap.set(e.seq, e);
      let actMore = Boolean(data.activity_has_more);
      let actCursor = data.activity_cursor ?? 0;
      let actGuard = 0;
      while (actMore && actCursor > 0 && actGuard < 20) {
        actGuard++;
        const nextAct = await api(`/threads/${encodeURIComponent(id)}/workroom?after=${encodeURIComponent(String(actCursor))}`);
        if (seq !== loadSeq || id !== threadId) return;
        for (const e of nextAct.activity || []) actMap.set(e.seq, e);
        actMore = Boolean(nextAct.activity_has_more);
        actCursor = nextAct.activity_cursor ?? actCursor;
        data = { ...nextAct, tasks: allTasks };
      }

      const mergedActivity = [...actMap.values()].sort((a, b) => a.seq - b.seq);
      const nextLatestSeq = Math.max(data.latest_activity_seq ?? 0, actCursor);
      const prevTasksById = new Map((snapshot?.tasks || []).map(t => [t.id, t]));
      let regressedCount = 0;
      const mergedTasks = allTasks.map(t => {
        const prev = prevTasksById.get(t.id);
        const prevVer = taskVersionsSeen.get(t.id) || 0;
        const nextVer = Number(t.version || 0);
        if (prev && nextVer < prevVer) {
          regressedCount++;
          return prev;
        }
        taskVersionsSeen.set(t.id, Math.max(prevVer, nextVer));
        return t;
      });
      const nextMaxVer = Math.max(0, ...mergedTasks.map(t => Number(t.version || 0)));
      // Monotonic freshness guard: never regress any individual task to an older version;
      // when server indicates full_snapshot / cursor_expired, reset cursor to the recovered server cursor.
      if (!opts.force && !data.full_snapshot && !data.cursor_expired && nextLatestSeq < latestSeqSeen && regressedCount === allTasks.length && allTasks.length > 0) return;
      if (data.full_snapshot || data.cursor_expired) {
        latestCursor = actCursor;
        latestSeqSeen = nextLatestSeq;
      } else {
        latestCursor = Math.max(latestCursor, actCursor);
        latestSeqSeen = Math.max(latestSeqSeen, nextLatestSeq);
      }
      maxVersionSeen = Math.max(maxVersionSeen, nextMaxVer);
      snapshot = { ...data, tasks: mergedTasks, activity: mergedActivity, activity_cursor: latestCursor };
      if (!selectedTaskId || !mergedTasks.some(t => t.id === selectedTaskId)) {
        const active = mergedTasks.find(t => !['done', 'cancelled'].includes(t.status)) || mergedTasks[0];
        selectedTaskId = active?.id || null;
        if (active && (!pinnedReview || pinnedReview.taskId !== active.id)) pinReviewFor(active);
      }
      render();
    } catch {
      renderVisibility();
    }
  }

  if (refs.tabs) {
    refs.tabs.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-wr-tab]');
      if (btn) {
        setTab(btn.dataset.wrTab);
        btn.focus();
      }
    });
  }
  if (mobileMq) {
    const onMqChange = () => {
      if (!mobileMq.matches && activeTab === 'manage') activeTab = 'chat';
      render();
    };
    if (typeof mobileMq.addEventListener === 'function') mobileMq.addEventListener('change', onMqChange);
    else if (typeof mobileMq.addListener === 'function') mobileMq.addListener(onMqChange);
  }
  window.addEventListener('online', () => { if (threadId && threadKind === 'group') void load(threadId, threadKind, { force: true }); });
  window.addEventListener('offline', () => render());

  return { load, render, setTab, clear: () => load(null, null), getSnapshot: () => snapshot };
}
