// Task board v2 UI module. All paths and JSON shapes follow contract-v1.md and contract-v2.md.

export const TASK_STATUSES = [
  { key: 'awaiting_approval', label: '승인 대기', tone: 'amber', core: true },
  { key: 'in_progress', label: '진행 중', tone: 'blue', core: true },
  { key: 'in_review', label: '검토 중', tone: 'purple', core: true },
  { key: 'assigned', label: '배정됨', tone: 'indigo', core: true },
  { key: 'waiting', label: '대기 중', tone: 'muted', core: true },
  { key: 'paused', label: '일시정지', tone: 'slate', core: false },
  { key: 'failed', label: '실패', tone: 'red', core: false },
  { key: 'done', label: '완료', tone: 'green', core: true },
  { key: 'cancelled', label: '취소됨', tone: 'muted', core: false }
];

export const GOAL_STATUSES = {
  planning: { label: '계획 중', tone: 'indigo' },
  active: { label: '진행 중', tone: 'blue' },
  done: { label: '완료', tone: 'green' },
  failed: { label: '실패', tone: 'red' },
  cancelled: { label: '취소됨', tone: 'muted' }
};

export const APPROVAL_CATEGORIES = {
  help: { label: '도움 요청', tone: 'indigo' },
  deploy: { label: '배포', tone: 'amber' },
  database: { label: '데이터베이스', tone: 'red' },
  cost: { label: '비용', tone: 'amber' },
  external_send: { label: '외부 전송', tone: 'purple' }
};

export const EVENT_KINDS = {
  created: '작업 생성',
  assigned: '배정됨',
  started: '작업 시작',
  progress: '진행 보고',
  submitted: '결과 제출',
  review_approved: '검토 승인',
  changes_requested: '수정 요청',
  done: '완료',
  failed: '실패',
  blocked: '승인 요청',
  approved: '승인됨',
  rejected: '거절됨',
  cancelled: '취소됨',
  paused: '일시정지',
  resumed: '재개됨',
  reassigned: '담당자 변경',
  reviewer_changed: '검토자 변경',
  stalled: '멈춤',
  availability_changed: '가용성 변경',
  goal_created: '목표 생성',
  goal_planned: '계획 완료',
  goal_done: '목표 완료',
  goal_cancelled: '목표 취소'
};

export const AVAILABILITY_STATES = {
  available: { key: 'available', label: '사용 가능', tone: 'green' },
  limited: { key: 'limited', label: '한도', tone: 'amber' },
  offline: { key: 'offline', label: '오프라인', tone: 'red' }
};

const TERMINAL_TASK_STATUSES = new Set(['done', 'failed', 'cancelled']);
const V1_REASSIGNABLE_STATUSES = new Set(['waiting', 'assigned', 'failed']);
const REASSIGNABLE_STATUSES = new Set(['waiting', 'assigned', 'in_progress', 'failed', 'in_review']);
const STALL_RESOLVING_EVENTS = new Set([
  'reassigned', 'started', 'progress', 'submitted', 'review_approved',
  'done', 'cancelled', 'resumed', 'reviewer_changed', 'approved'
]);
const STATUS_MAP = new Map(TASK_STATUSES.map(item => [item.key, item]));

export function normalizeFallbacks(value) {
  let raw = value;
  if (typeof raw === 'string' && raw.trim()) {
    try { raw = JSON.parse(raw); } catch { raw = {}; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [agentId, list] of Object.entries(raw)) {
    if (typeof agentId !== 'string' || !agentId) continue;
    const arr = Array.isArray(list) ? list : [];
    const seen = new Set([agentId]);
    const clean = [];
    for (const id of arr) {
      if (typeof id === 'string' && id && !seen.has(id)) {
        seen.add(id);
        clean.push(id);
        if (clean.length >= 6) break;
      }
    }
    if (clean.length > 0) out[agentId] = clean;
  }
  return out;
}

export function normalizeAvailabilityItem(item, nowMs = Date.now()) {
  if (!item || typeof item !== 'object') return null;
  const principal_id = typeof item.principal_id === 'string' && item.principal_id
    ? item.principal_id
    : (typeof item.id === 'string' && item.id ? item.id : '');
  if (!principal_id) return null;
  const state = ['available', 'limited', 'offline'].includes(item.state) ? item.state : 'available';
  const until = typeof item.until === 'string' && item.until.trim() ? item.until.trim() : null;
  const expired = state === 'limited' && until && Number.isFinite(Date.parse(until)) && Date.parse(until) <= nowMs;
  const effective_state = ['available', 'limited', 'offline'].includes(item.effective_state)
    ? item.effective_state
    : (expired ? 'available' : state);
  return {
    principal_id,
    name: typeof item.name === 'string' && item.name ? item.name : principal_id,
    state,
    effective_state,
    until,
    reason: typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim() : null,
    set_by: typeof item.set_by === 'string' && item.set_by ? item.set_by : null,
    updated_at: item.updated_at ?? null
  };
}

function parseEventData(data) {
  if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  if (typeof data === 'string' && data.trim()) {
    try {
      const parsed = JSON.parse(data);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function deriveTaskBadges(task, events = [], resolveName = id => id) {
  const ordered = (Array.isArray(events) ? events : [])
    .filter(ev => ev && typeof ev === 'object' && ev.kind)
    .map((ev, index) => ({ ev, index }))
    .sort((a, b) => {
      const aSeq = Number(a.ev.seq), bSeq = Number(b.ev.seq);
      if (Number.isFinite(aSeq) && Number.isFinite(bSeq) && aSeq !== bSeq) return aSeq - bSeq;
      const aTime = Date.parse(a.ev.created_at ?? ''), bTime = Date.parse(b.ev.created_at ?? '');
      if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return aTime - bTime;
      return a.index - b.index;
    })
    .map(entry => entry.ev);

  const badges = [];

  let lastReassigned = null;
  let lastSubmitted = null;
  let lastStalledIndex = -1;
  let lastStalledData = null;

  for (let i = 0; i < ordered.length; i++) {
    const ev = ordered[i];
    if (ev.kind === 'reassigned') lastReassigned = ev;
    if (ev.kind === 'submitted') lastSubmitted = ev;
    if (ev.kind === 'stalled') {
      lastStalledIndex = i;
      lastStalledData = parseEventData(ev.data);
    }
  }

  if (lastReassigned) {
    const data = parseEventData(lastReassigned.data);
    if (data.auto === true) {
      badges.push({
        kind: 'handoff',
        tone: 'indigo',
        labelKey: '인계됨',
        from: typeof data.from === 'string' ? data.from : null
      });
    }
  }

  if (lastSubmitted) {
    const data = parseEventData(lastSubmitted.data);
    if (typeof data.proxy_by === 'string' && data.proxy_by.trim()) {
      badges.push({
        kind: 'proxy',
        tone: 'purple',
        labelKey: '대리 제출 (by {0})',
        proxyBy: data.proxy_by,
        proxyName: resolveName(data.proxy_by)
      });
    }
  }

  const terminal = TERMINAL_TASK_STATUSES.has(task?.status);
  if (!terminal) {
    let resolvedAfterStall = false;
    if (lastStalledIndex >= 0) {
      for (let i = lastStalledIndex + 1; i < ordered.length; i++) {
        if (STALL_RESOLVING_EVENTS.has(ordered[i].kind)) {
          resolvedAfterStall = true;
          break;
        }
      }
    }
    if ((lastStalledIndex >= 0 && !resolvedAfterStall) || task?.stalled === true) {
      badges.push({
        kind: 'stalled',
        tone: 'red',
        labelKey: '멈춤',
        reason: lastStalledData?.reason ?? null,
        waitUntil: lastStalledData?.wait_until ?? null
      });
    }
  }

  return badges;
}

export function normalizeList(payload, ...keys) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['items', ...keys]) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

export function normalizeSettings(payload) {
  const raw = payload && typeof payload === 'object'
    ? (payload.settings && typeof payload.settings === 'object' ? payload.settings : payload)
    : {};
  const cap = Number(raw.daily_task_cap);
  const handoff = Number(raw.handoff_minutes);
  const proxyAgents = [...new Set(parseJsonArray(raw.proxy_agents).filter(v => typeof v === 'string' && v.trim()))];
  return {
    pm_id: typeof raw.pm_id === 'string' && raw.pm_id ? raw.pm_id : null,
    paused: Boolean(raw.paused),
    daily_task_cap: Number.isSafeInteger(cap) && cap >= 0 ? cap : 20,
    fallbacks: normalizeFallbacks(raw.fallbacks),
    handoff_minutes: Number.isSafeInteger(handoff) && handoff >= 0 ? handoff : 60,
    proxy_agents: proxyAgents,
    updated_at: raw.updated_at ?? null
  };
}

export function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function safeExternalUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch {}
  return null;
}

export function computeGoalProgress(goal, tasks = []) {
  const goalTasks = tasks.filter(task => task && task.goal_id === goal?.id);
  if (goalTasks.length > 0) {
    const done = goalTasks.filter(task => task.status === 'done').length;
    const failed = goalTasks.filter(task => task.status === 'failed').length;
    const cancelled = goalTasks.filter(task => task.status === 'cancelled').length;
    const active = goalTasks.length - done - failed - cancelled;
    return { done, total: goalTasks.length, active, failed, cancelled };
  }
  const total = Number(goal?.task_count ?? goal?.total_tasks ?? 0) || 0;
  const done = Number(goal?.done_count ?? goal?.done_tasks ?? 0) || 0;
  return { done, total, active: Math.max(0, total - done), failed: 0, cancelled: 0 };
}

export function groupTasksByStatus(tasks = []) {
  const buckets = new Map(TASK_STATUSES.map(status => [status.key, []]));
  const extra = [];
  for (const task of tasks) {
    if (!task) continue;
    const bucket = buckets.get(task.status);
    if (bucket) bucket.push(task);
    else extra.push(task);
  }
  const columns = TASK_STATUSES
    .filter(status => status.core || buckets.get(status.key).length > 0)
    .map(status => ({ ...status, tasks: buckets.get(status.key) }));
  if (extra.length > 0) {
    columns.push({ key: 'other', label: '기타', tone: 'muted', core: false, tasks: extra });
  }
  return columns;
}

export function taskActionsFor(task, me, goal = null, { v2 = true, pmId = null } = {}) {
  if (!task || !me) return { canPause: false, canResume: false, canCancel: false, canReassign: false, canChangeReviewer: false };
  const isOwner = me.kind === 'owner';
  const isGoalPm = Boolean(goal ? goal.pm_id && goal.pm_id === me.id : (pmId && pmId === me.id));
  const terminal = TERMINAL_TASK_STATUSES.has(task.status);
  const reassignable = v2 ? REASSIGNABLE_STATUSES : V1_REASSIGNABLE_STATUSES;
  return {
    canPause: isOwner && !terminal && task.status !== 'paused',
    canResume: isOwner && task.status === 'paused',
    canCancel: isOwner && !terminal,
    canReassign: (isOwner || isGoalPm) && reassignable.has(task.status),
    canChangeReviewer: v2 && (isOwner || isGoalPm) && !terminal
  };
}

export function availabilityStateMeta(state) {
  return AVAILABILITY_STATES[state] ?? { key: state ?? 'available', label: state ?? '사용 가능', tone: 'muted' };
}

export function statusMeta(status) {
  return STATUS_MAP.get(status) ?? { key: status ?? 'unknown', label: status ?? '알 수 없음', tone: 'muted' };
}

export function goalStatusMeta(status) {
  return GOAL_STATUSES[status] ?? { label: status ?? '알 수 없음', tone: 'muted' };
}

// Approval card (item 70): decision state from the server's card_state, falling
// back to status/expiry for older servers.
export function approvalCardState(approval, now = Date.now()) {
  const state = approval.card_state ?? (approval.superseded_by ? 'superseded'
    : approval.status === 'pending' && approval.expires_at && Date.parse(approval.expires_at) <= now ? 'expired' : approval.status ?? 'pending');
  const meta = { pending: ['승인 대기', 'amber'], approved: ['승인됨', 'green'], rejected: ['거절됨', 'red'],
    expired: ['만료됨 · 요청자가 다시 요청해야 합니다', 'red'], superseded: ['변경된 요청으로 대체됨 · 새 카드에서 다시 결정', 'muted'] }[state] ?? [state, 'amber'];
  return { state, label: meta[0], tone: meta[1] };
}
export function approvalEffectState(approval) {
  const state = approval.effect_state ?? approval.effect_status ?? (approval.status === 'approved' && !approval.superseded_by ? 'not_reported' : null);
  if (!state) return null;
  const meta = { not_reported: ['아직 실행 보고 없음', 'muted'], succeeded: ['실행 성공', 'green'], failed: ['실행 실패', 'red'], unknown: ['실행 결과 확인 필요', 'amber'] }[state];
  return meta ? { state, label: meta[0], tone: meta[1] } : null;
}
export function approvalBinding(approval, now = Date.now()) {
  const rows = [];
  if (approval.attempt != null) rows.push(['시도', `#${approval.attempt}`]);
  if (approval.target) rows.push(['대상', approval.target]);
  if (approval.effect) rows.push(['효과', approval.effect]);
  if (approval.expires_at) {
    const left = Math.round((Date.parse(approval.expires_at) - now) / 60000);
    rows.push(['만료', left > 0 ? `${new Date(approval.expires_at).toLocaleString('ko-KR')} (${left}분 남음)` : `${new Date(approval.expires_at).toLocaleString('ko-KR')} (만료)`]);
  }
  return rows;
}

export function approvalCategoryMeta(category) {
  return APPROVAL_CATEGORIES[category] ?? { label: category ?? '확인 필요', tone: 'amber' };
}

export function eventKindLabel(kind) {
  return EVENT_KINDS[kind] ?? kind ?? '이벤트';
}

export function createTaskBoard({
  root,
  api,
  getMe,
  getPrincipals,
  avatar,
  toast,
  t = (s, ...v) => String(s).replace(/\{(\d+)\}/g, (_, i) => String(v[i] ?? `{${i}}`)),
  locale = () => 'ko-KR',
  onUnauthorized = () => {},
  openThread = () => {},
  onBack = () => {},
  navBadges = [],
  menuToggle = null
}) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (text, className, onClick) => {
    const node = el('button', className, text);
    node.type = 'button';
    if (onClick) node.addEventListener('click', onClick);
    return node;
  };
  const nextKey = () => globalThis.crypto?.randomUUID?.() ?? `tb_${Date.now()}_${Math.random().toString(36).slice(2)}`;

  const state = {
    viewActive: false,
    realtimeConnected: false,
    generation: 0,
    backendUnsupported: false,
    v2Supported: false,
    loading: false,
    syncError: '',
    lastSyncedAt: 0,
    activeTab: 'board', // 'board' | 'approvals' | 'unread' | 'schedules' | 'settings'
    goalFilter: 'all', // 'all' | 'open' | 'done' | 'closed'
    assigneeFilter: '',
    selectedGoalId: null,
    selectedGoalDetail: null,
    selectedTaskId: null,
    taskDetail: null,
    taskDetailLoading: false,
    taskDetailError: '',
    goals: [],
    tasks: [],
    approvals: [],
    unreadEvents: [],
    schedules: [],
    availability: [],
    settings: normalizeSettings(null),
    draftFallbacks: {},
    draftProxyAgents: [],
    settingsDirty: false,
    settingsLoaded: false,
    editingScheduleId: null,
    goalComposeSignature: '',
    goalComposeKey: ''
  };

  const approvalNotes = new Map();
  const taskEventsByTaskId = new Map();
  let pollTimer = null;
  let realtimeDebounce = null;
  let detailLoadToken = 0;
  let goalLoadToken = 0;
  let busyRefresh = null;

  const isOwner = () => getMe()?.kind === 'owner';
  const isCurrentPm = () => Boolean(getMe()?.id && state.settings.pm_id && getMe().id === state.settings.pm_id);
  const canEditAvailability = item => Boolean(item) && (isOwner() || isCurrentPm() || (Boolean(getMe()?.id) && item.principal_id === getMe().id));
  const principalById = id => getPrincipals().find(p => p.id === id) ?? null;
  const availabilityById = id => state.availability.find(a => a.principal_id === id) ?? null;
  const principalName = id => {
    if (!id) return '-';
    return principalById(id)?.name ?? availabilityById(id)?.name ?? id;
  };
  const knownAgents = () => {
    const out = [];
    const seen = new Set();
    for (const p of getPrincipals()) {
      if (p && p.kind === 'agent' && p.active !== false && !seen.has(p.id)) {
        seen.add(p.id);
        out.push({ id: p.id, name: p.name || p.id });
      }
    }
    for (const a of state.availability) {
      if (a && a.principal_id && !seen.has(a.principal_id)) {
        seen.add(a.principal_id);
        out.push({ id: a.principal_id, name: a.name || a.principal_id });
      }
    }
    return out;
  };
  const cloneFallbacks = map => {
    const out = {};
    for (const [k, v] of Object.entries(map || {})) {
      if (Array.isArray(v) && v.length > 0) out[k] = [...v];
    }
    return out;
  };
  const toDateTimeLocalValue = iso => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const eventsForTask = task => {
    if (!task) return [];
    const merged = [];
    const seen = new Set();
    const pushEvent = ev => {
      if (!ev || typeof ev !== 'object' || !ev.kind) return;
      const key = ev.seq !== undefined && ev.seq !== null
        ? `seq:${ev.seq}`
        : `${ev.kind}:${ev.created_at ?? ''}:${ev.actor_id ?? ''}:${JSON.stringify(ev.data ?? {})}`;
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(ev);
    };
    if (Array.isArray(task.events)) task.events.forEach(pushEvent);
    if (Array.isArray(task.recent_events)) task.recent_events.forEach(pushEvent);
    if (task.last_event && typeof task.last_event === 'object') pushEvent(task.last_event);
    const cached = taskEventsByTaskId.get(task.id);
    if (Array.isArray(cached)) cached.forEach(pushEvent);
    for (const ev of state.unreadEvents) {
      if (ev && ev.task_id === task.id) pushEvent(ev);
    }
    return merged;
  };
  const formatTime = value => {
    if (!value) return '-';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const formatShortTime = value => {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  };

  function updateHash(hashValue) {
    try {
      const target = location.pathname + location.search + (hashValue ? `#${hashValue}` : '');
      if (location.pathname + location.search + location.hash !== target) {
        history.replaceState(null, '', target);
      }
    } catch {}
  }

  function handleError(error, { silent = false } = {}) {
    if (error?.status === 401) {
      reset();
      onUnauthorized();
      return true;
    }
    if (!silent && error?.message) toast(error.message);
    return false;
  }

  function updateNavBadges() {
    const count = isOwner() && !state.backendUnsupported ? state.unreadEvents.length : 0;
    const text = count > 99 ? '99+' : String(count);
    for (const badge of navBadges) {
      if (!badge) continue;
      badge.textContent = text;
      badge.hidden = count === 0;
    }
    if (menuToggle) menuToggle.classList.toggle('has-task-unread', count > 0);
  }

  // --- Build persistent shell DOM ---
  root.replaceChildren();

  const backBtn = button('← 대화로 돌아가기', 'text-button tb-back-chats', () => onBack());

  const header = el('header', 'tb-header');
  const headerLeft = el('div', 'tb-header-title');
  const titleRow = el('div', 'tb-title-row');
  const titleEl = el('h1', '', '작업 보드');
  const pausedPill = el('span', 'tb-pill tb-tone-amber', '전체 일시정지됨');
  pausedPill.hidden = true;
  titleRow.append(titleEl, pausedPill);
  const subtitleEl = el('p', 'fine', '목표를 보내면 PM 에이전트가 작업을 분할하고 배정합니다.');
  headerLeft.append(titleRow, subtitleEl);

  const headerActions = el('div', 'tb-header-actions');
  const syncStamp = el('span', 'fine tb-sync-stamp');
  syncStamp.setAttribute('role', 'status');
  const quickUnpauseBtn = button('일시정지 해제', 'secondary tb-btn-compact', () => void toggleGlobalPause(false));
  quickUnpauseBtn.hidden = true;
  const unreadJumpBtn = button('알림', 'secondary tb-btn-compact', () => switchTab('unread'));
  unreadJumpBtn.hidden = true;
  const refreshBtn = button('새로고침', 'secondary tb-btn-compact', () => void refreshAll({ manual: true }));
  headerActions.append(syncStamp, quickUnpauseBtn, unreadJumpBtn, refreshBtn);
  header.append(headerLeft, headerActions);

  // Backend 404 / error banner
  const unsupportedCard = el('section', 'tb-banner tb-banner-warn');
  unsupportedCard.hidden = true;
  unsupportedCard.setAttribute('role', 'status');
  const unsupportedTitle = el('h2', '', t('Backend update required'));
  const unsupportedDesc = el('p', 'fine', t('This server does not have the Tasks API (/api/v1/goals) deployed yet. Update the backend and try again.'));
  const unsupportedRetry = button(t('Retry'), 'secondary tb-retry-btn', () => {
    state.backendUnsupported = false;
    void refreshAll({ manual: true });
  });
  unsupportedCard.append(unsupportedTitle, unsupportedDesc, unsupportedRetry);

  const errorBanner = el('section', 'tb-banner tb-banner-error');
  errorBanner.hidden = true;
  errorBanner.setAttribute('role', 'alert');
  const errorTitle = el('h2', '', t('Could not load Tasks.'));
  const errorDesc = el('p', 'fine', '');
  const errorRetry = button(t('Retry'), 'secondary tb-retry-btn', () => {
    state.syncError = '';
    void refreshAll({ manual: true });
  });
  errorBanner.append(errorTitle, errorDesc, errorRetry);

  // Persistent Goal Composer (owner-only)
  const composerCard = el('section', 'tb-card tb-composer');
  composerCard.hidden = true;
  const composerTop = el('div', 'tb-composer-top');
  const composerHeading = el('h2', '', '목표 보내기');
  const composerPmInfo = el('div', 'tb-composer-pm');
  composerTop.append(composerHeading, composerPmInfo);

  const composerForm = el('form', 'tb-composer-form');
  composerForm.autocomplete = 'off';
  const composerLabel = el('label', 'sr-only', '목표 내용');
  composerLabel.htmlFor = 'tb-goal-text';
  const composerInput = el('textarea', 'tb-goal-input');
  composerInput.id = 'tb-goal-text';
  composerInput.rows = 3;
  composerInput.maxLength = 4000;
  composerInput.placeholder = '달성할 목표를 입력하세요. PM 에이전트가 작업을 분할하고 담당자에게 배정합니다.';
  const composerFoot = el('div', 'tb-composer-foot');
  const composerHint = el('span', 'fine tb-composer-hint');
  const composerSubmit = el('button', 'primary tb-composer-submit', '목표 보내기');
  composerSubmit.type = 'submit';
  composerFoot.append(composerHint, composerSubmit);
  const composerError = el('p', 'error');
  composerError.setAttribute('role', 'alert');
  composerForm.append(composerLabel, composerInput, composerFoot, composerError);
  composerCard.append(composerTop, composerForm);

  composerForm.addEventListener('submit', async event => {
    event.preventDefault();
    const text = composerInput.value.trim();
    composerError.textContent = '';
    if (!text) {
      composerError.textContent = '목표 내용을 입력해 주세요.';
      composerInput.focus();
      return;
    }
    if (state.goalComposeSignature !== text) {
      state.goalComposeSignature = text;
      state.goalComposeKey = nextKey();
    }
    composerSubmit.disabled = true;
    try {
      const res = await api('/goals', { method: 'POST', data: { text }, key: state.goalComposeKey });
      composerInput.value = '';
      state.goalComposeSignature = '';
      state.goalComposeKey = '';
      toast('목표를 전송했습니다. PM 에이전트가 작업을 계획합니다.');
      if (res?.goal?.id) {
        state.selectedGoalId = res.goal.id;
        state.activeTab = 'board';
      }
      await refreshAll();
    } catch (error) {
      if (handleError(error, { silent: true })) return;
      if (error.status === 409 && (error.code === 'no_pm' || /pm/i.test(error.message || ''))) {
        composerError.textContent = 'PM 에이전트가 설정되지 않았습니다. 설정 탭에서 PM을 먼저 지정해 주세요.';
      } else if (error.status === 404) {
        state.backendUnsupported = true;
        renderAll();
      } else {
        composerError.textContent = error.message || '목표를 전송하지 못했습니다.';
      }
    } finally {
      composerSubmit.disabled = false;
    }
  });

  // Urgent alert strip (shows pending approvals / unread when on Board tab)
  const alertStrip = el('div', 'tb-alert-strip');
  alertStrip.hidden = true;

  // Sub-navigation tabs
  const tabsBar = el('div', 'tb-tabs');
  tabsBar.setAttribute('role', 'tablist');
  tabsBar.setAttribute('aria-label', '작업 보드 섹션');

  // Content panels
  const workspaceBody = el('div', 'tb-body');
  const boardPanel = el('section', 'tb-panel');
  const approvalsPanel = el('section', 'tb-panel');
  const unreadPanel = el('section', 'tb-panel');
  const schedulesPanel = el('section', 'tb-panel');
  const settingsPanel = el('section', 'tb-panel');
  workspaceBody.append(boardPanel, approvalsPanel, unreadPanel, schedulesPanel, settingsPanel);

  // Task detail drawer / page overlay
  const detailOverlay = el('aside', 'tb-detail-drawer');
  detailOverlay.hidden = true;
  detailOverlay.setAttribute('aria-label', '작업 상세');

  // Persistent Agent Availability card (v2 only; hidden if GET /agent-availability returns 404)
  const availabilityCard = el('section', 'tb-card tb-availability-card');
  availabilityCard.dataset.v2Section = 'availability';
  availabilityCard.hidden = true;
  const availabilityHeading = el('h2', '', t('에이전트 상태'));
  const availabilityDesc = el('p', 'fine', t('에이전트의 작업 가능 상태를 관리합니다. 한도 또는 오프라인으로 변경하면 대체 담당자에게 자동 인계됩니다.'));
  const availabilityListEl = el('div', 'tb-stack tb-availability-list');
  availabilityCard.append(availabilityHeading, availabilityDesc, availabilityListEl);

  // Persistent Settings form
  const settingsCard = el('div', 'tb-card tb-settings-card');
  const settingsForm = el('form', 'tb-settings-form');
  const pmLabel = el('label', 'tb-field', 'PM 에이전트');
  const pmSelect = el('select');
  pmSelect.id = 'tb-setting-pm';
  pmSelect.name = 'pm_id';
  pmLabel.append(pmSelect, el('small', 'field-hint', '새 목표를 받아 작업을 분할하고 배정할 PM 에이전트를 선택합니다.'));

  const pauseWrap = el('label', 'tb-toggle-row');
  const pauseCheckbox = el('input');
  pauseCheckbox.type = 'checkbox';
  pauseCheckbox.id = 'tb-setting-paused';
  pauseCheckbox.name = 'paused';
  const pauseCopy = el('div');
  pauseCopy.append(
    el('strong', '', '전체 작업 일시정지'),
    el('small', 'fine', '켜면 새 배정 알림이 보류되고 에이전트가 작업을 시작할 수 없습니다. 해제 시 대기 중인 배정이 발송됩니다.')
  );
  pauseWrap.append(pauseCheckbox, pauseCopy);

  const capLabel = el('label', 'tb-field', '에이전트 일일 작업 상한 (daily cap)');
  const capInput = el('input');
  capInput.type = 'number';
  capInput.id = 'tb-setting-cap';
  capInput.name = 'daily_task_cap';
  capInput.min = '0';
  capInput.max = String(Number.MAX_SAFE_INTEGER);
  capInput.step = '1';
  capInput.required = true;
  capLabel.append(capInput, el('small', 'field-hint', 'UTC 하루 기준으로 에이전트 1명이 시작할 수 있는 최대 작업 수입니다.'));

  // v2 Settings fields (hidden if GET /agent-availability returns 404)
  const v2SettingsWrap = el('div', 'tb-v2-settings');
  v2SettingsWrap.dataset.v2Section = 'task-settings-v2';
  v2SettingsWrap.hidden = true;

  const handoffLabel = el('label', 'tb-field');
  const handoffLabelText = el('span', 'tb-field-heading', t('진행 중 작업 인계 기준 (분)'));
  const handoffInput = el('input');
  handoffInput.type = 'number';
  handoffInput.id = 'tb-setting-handoff';
  handoffInput.name = 'handoff_minutes';
  handoffInput.min = '0';
  handoffInput.max = '10080';
  handoffInput.step = '1';
  handoffInput.value = '60';
  const handoffHint = el('small', 'field-hint', t('에이전트 복귀 예정 시각이 이 시간보다 많이 남았거나 미정이면 진행 중인 작업을 대체 담당자에게 자동 인계합니다.'));
  handoffLabel.append(handoffLabelText, handoffInput, handoffHint);

  const fallbacksField = el('div', 'tb-field tb-fallbacks-field');
  fallbacksField.dataset.v2Section = 'fallbacks';
  const fallbacksHeading = el('span', 'tb-field-heading', t('대체 담당'));
  const fallbacksHint = el('small', 'field-hint', t('에이전트가 한도/오프라인 상태일 때 순서대로 대체 투입할 에이전트를 지정합니다 (최대 6명, 미지정 에이전트는 자동 선택되지 않음).'));
  const fallbackListEl = el('div', 'tb-fallback-list');
  fallbacksField.append(fallbacksHeading, fallbacksHint, fallbackListEl);

  const proxyField = el('div', 'tb-field tb-proxy-field');
  proxyField.dataset.v2Section = 'proxy-agents';
  const proxyHeading = el('span', 'tb-field-heading', t('대리 제출 에이전트'));
  const proxyHint = el('small', 'field-hint', t('CLI가 없는 호스팅 봇(Muse, Grok, Dots 등)을 선택하면 배정 메시지에 PM 대리 제출 안내가 추가됩니다.'));
  const proxyListEl = el('div', 'tb-proxy-list');
  proxyField.append(proxyHeading, proxyHint, proxyListEl);

  v2SettingsWrap.append(handoffLabel, fallbacksField, proxyField);

  const settingsActions = el('div', 'tb-form-actions');
  const settingsSaveBtn = el('button', 'primary', '설정 저장');
  settingsSaveBtn.type = 'submit';
  const settingsStatus = el('span', 'fine');
  settingsStatus.setAttribute('role', 'status');
  settingsActions.append(settingsSaveBtn, settingsStatus);

  const settingsReadOnlyNotice = el('p', 'fine tb-readonly-note', '소유자만 작업 설정을 변경할 수 있습니다.');
  settingsReadOnlyNotice.hidden = true;

  for (const input of [pmSelect, pauseCheckbox, capInput, handoffInput]) {
    input.addEventListener('change', () => { state.settingsDirty = true; settingsStatus.textContent = ''; });
  }
  settingsForm.append(pmLabel, pauseWrap, capLabel, v2SettingsWrap, settingsReadOnlyNotice, settingsActions);
  settingsCard.append(el('h2', '', '작업 보드 설정'), settingsForm);
  settingsPanel.append(availabilityCard, settingsCard);

  settingsForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!isOwner()) return;
    const dailyCap = Number(capInput.value);
    const payload = {
      pm_id: pmSelect.value || null,
      paused: Boolean(pauseCheckbox.checked),
      daily_task_cap: dailyCap
    };
    if (state.v2Supported) {
      const handoffMinutes = Number(handoffInput.value);
      if (!Number.isSafeInteger(handoffMinutes) || handoffMinutes < 0) {
        settingsStatus.textContent = t('인계 기준 시간은 0 이상의 정수여야 합니다.');
        return;
      }
      payload.fallbacks = normalizeFallbacks(state.draftFallbacks);
      payload.handoff_minutes = handoffMinutes;
      payload.proxy_agents = [...new Set(state.draftProxyAgents.filter(v => typeof v === 'string' && v.trim()))];
    }
    settingsSaveBtn.disabled = true;
    settingsStatus.textContent = '저장 중…';
    try {
      const res = await api('/task-settings', { method: 'PUT', data: payload, key: nextKey() });
      state.settings = normalizeSettings(res?.pm_id !== undefined || res?.settings ? res : { ...state.settings, ...payload });
      state.draftFallbacks = cloneFallbacks(state.settings.fallbacks);
      state.draftProxyAgents = [...state.settings.proxy_agents];
      state.settingsDirty = false;
      state.settingsLoaded = true;
      settingsStatus.textContent = '저장되었습니다.';
      toast('작업 보드 설정을 저장했습니다.');
      renderAll();
    } catch (error) {
      settingsStatus.textContent = '';
      handleError(error);
    } finally {
      settingsSaveBtn.disabled = false;
    }
  });

  // Persistent Schedule creation form + list container
  const scheduleCreateCard = el('div', 'tb-card');
  const scheduleForm = el('form', 'tb-schedule-form');
  const schedTextLabel = el('label', 'tb-field', '반복 목표 내용');
  const schedTextInput = el('textarea');
  schedTextInput.id = 'tb-schedule-text';
  schedTextInput.rows = 2;
  schedTextInput.maxLength = 4000;
  schedTextInput.required = true;
  schedTextInput.placeholder = '예: 최근 24시간 오류 로그와 배포 상태를 점검하고 요약해 주세요.';
  schedTextLabel.append(schedTextInput);

  const schedRow = el('div', 'tb-schedule-grid');
  const schedHoursLabel = el('label', 'tb-field', '실행 주기 (시간)');
  const schedHoursInput = el('input');
  schedHoursInput.id = 'tb-schedule-hours';
  schedHoursInput.type = 'number';
  schedHoursInput.min = '1';
  schedHoursInput.step = '1';
  schedHoursInput.value = '24';
  schedHoursInput.required = true;
  schedHoursLabel.append(schedHoursInput);

  const schedFirstLabel = el('label', 'tb-field', '첫 실행 시각 (선택)');
  const schedFirstInput = el('input');
  schedFirstInput.id = 'tb-schedule-first';
  schedFirstInput.type = 'datetime-local';
  schedFirstLabel.append(schedFirstInput);
  schedRow.append(schedHoursLabel, schedFirstLabel);

  const schedError = el('p', 'error');
  schedError.setAttribute('role', 'alert');
  const schedSubmit = el('button', 'primary', '예약 추가');
  schedSubmit.type = 'submit';
  scheduleForm.append(schedTextLabel, schedRow, schedSubmit, schedError);
  scheduleCreateCard.append(el('h2', '', '반복 목표 예약 추가'), scheduleForm);

  const schedulesListWrap = el('div', 'tb-card tb-schedules-list-card');
  const schedulesListEl = el('div', 'tb-stack');
  schedulesListWrap.append(el('h2', '', '등록된 예약'), schedulesListEl);
  schedulesPanel.append(scheduleCreateCard, schedulesListWrap);

  scheduleForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!isOwner()) return;
    schedError.textContent = '';
    const text = schedTextInput.value.trim();
    const everyHours = Math.floor(Number(schedHoursInput.value));
    if (!text) { schedError.textContent = '목표 내용을 입력해 주세요.'; return; }
    if (!Number.isFinite(everyHours) || everyHours < 1) { schedError.textContent = '실행 주기는 1시간 이상이어야 합니다.'; return; }
    const data = { text, every_hours: everyHours };
    if (schedFirstInput.value) {
      const dt = new Date(schedFirstInput.value);
      if (!Number.isNaN(dt.getTime())) data.first_run_at = dt.toISOString();
    }
    schedSubmit.disabled = true;
    try {
      await api('/goal-schedules', { method: 'POST', data, key: nextKey() });
      schedTextInput.value = '';
      schedHoursInput.value = '24';
      schedFirstInput.value = '';
      toast('반복 목표 예약을 추가했습니다.');
      await refreshSchedules();
      renderSchedules();
    } catch (error) {
      if (!handleError(error, { silent: true })) schedError.textContent = error.message || '예약을 추가하지 못했습니다.';
    } finally {
      schedSubmit.disabled = false;
    }
  });

  root.append(backBtn, header, unsupportedCard, errorBanner, composerCard, alertStrip, tabsBar, workspaceBody, detailOverlay);

  // Close task detail on Escape when view is active
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && state.viewActive && state.selectedTaskId) {
      closeTaskDetail();
    }
  });

  // --- Data fetching ---
  async function toggleGlobalPause(paused) {
    if (!isOwner()) return;
    try {
      const res = await api('/task-settings', {
        method: 'PUT',
        data: { pm_id: state.settings.pm_id, paused: Boolean(paused), daily_task_cap: state.settings.daily_task_cap },
        key: nextKey()
      });
      state.settings = normalizeSettings(res?.paused !== undefined || res?.settings ? res : { ...state.settings, paused });
      state.settingsDirty = false;
      toast(paused ? '전체 작업을 일시정지했습니다.' : '전체 작업 일시정지를 해제했습니다.');
      await refreshAll();
    } catch (error) {
      handleError(error);
    }
  }

  async function refreshUnreadOnly() {
    if (!isOwner() || state.backendUnsupported || !getMe()) return;
    const gen = state.generation;
    try {
      const res = await api('/task-events/unread');
      if (gen !== state.generation) return;
      state.unreadEvents = normalizeList(res, 'events', 'task_events');
      updateNavBadges();
      if (state.viewActive) {
        renderTabs();
        renderAlertStrip();
        if (state.activeTab === 'unread') renderUnread();
      }
    } catch (error) {
      if (gen !== state.generation) return;
      if (error?.status === 404) {
        state.backendUnsupported = true;
        state.unreadEvents = [];
        updateNavBadges();
        return;
      }
      if (error?.status === 401) { reset(); onUnauthorized(); }
    }
  }

  async function refreshSchedules() {
    if (!isOwner() || state.backendUnsupported) { state.schedules = []; return; }
    const gen = state.generation;
    try {
      const res = await api('/goal-schedules');
      if (gen !== state.generation) return;
      state.schedules = normalizeList(res, 'schedules', 'goal_schedules');
    } catch (error) {
      if (gen !== state.generation) return;
      if (error?.status === 404) return;
      if (error?.status === 401) { reset(); onUnauthorized(); }
    }
  }

  async function loadGoalDetail(goalId) {
    if (!goalId || state.backendUnsupported) return;
    const token = ++goalLoadToken, gen = state.generation;
    try {
      const res = await api(`/goals/${encodeURIComponent(goalId)}`);
      if (token !== goalLoadToken || gen !== state.generation) return;
      state.selectedGoalDetail = {
        goal: res?.goal ?? res,
        tasks: normalizeList(res?.tasks ?? [], 'tasks')
      };
      if (state.viewActive) renderBoard();
    } catch (error) {
      if (token !== goalLoadToken || gen !== state.generation) return;
      if (error?.status === 404) {
        state.selectedGoalDetail = null;
        toast('해당 목표를 찾을 수 없습니다.');
        state.selectedGoalId = null;
        if (state.viewActive) renderBoard();
        return;
      }
      handleError(error);
    }
  }

  async function loadTaskDetail(taskId, { silent = false } = {}) {
    if (!taskId) return;
    const token = ++detailLoadToken, gen = state.generation;
    if (!silent) {
      state.taskDetailLoading = true;
      state.taskDetailError = '';
      renderDetail();
    }
    try {
      const res = await api(`/tasks/${encodeURIComponent(taskId)}`);
      if (token !== detailLoadToken || gen !== state.generation) return;
      const loadedEvents = normalizeList(res?.events ?? [], 'events', 'task_events');
      taskEventsByTaskId.set(taskId, loadedEvents);
      state.taskDetail = {
        task: res?.task ?? res,
        events: loadedEvents,
        approvals: normalizeList(res?.approvals ?? [], 'approvals')
      };
      state.taskDetailLoading = false;
      state.taskDetailError = '';
      renderDetail();
      if (state.viewActive && state.activeTab === 'board') renderBoard();
    } catch (error) {
      if (token !== detailLoadToken || gen !== state.generation) return;
      state.taskDetailLoading = false;
      if (error?.status === 401) { reset(); onUnauthorized(); return; }
      if (error?.status === 404 && state.backendUnsupported) {
        state.taskDetailError = t('Backend update required');
      } else if (error?.status === 404) {
        state.taskDetailError = t('Task not found.');
      } else {
        state.taskDetailError = error?.message || t('Could not load task details.');
      }
      renderDetail();
    }
  }

  async function refreshAll({ manual = false } = {}) {
    if (!getMe()) {
      if (manual) {
        state.syncError = t('Sign in to view tasks.');
        if (state.viewActive) renderAll();
      }
      return;
    }
    if (busyRefresh) return busyRefresh;
    const gen = state.generation;
    state.loading = true;
    state.syncError = '';
    if (state.viewActive) {
      refreshBtn.disabled = true;
      if (manual) syncStamp.textContent = '동기화 중…';
    }
    busyRefresh = (async () => {
      try {
        // Probe /goals first (or alongside core endpoints) so 404 degrades gracefully without noise.
        const goalsRes = await api('/goals');
        if (gen !== state.generation) return;
        state.backendUnsupported = false;
        state.goals = normalizeList(goalsRes, 'goals');

        const requests = [
          api('/tasks?limit=200').then(r => ({ ok: true, value: normalizeList(r, 'tasks') })).catch(e => ({ ok: false, error: e })),
          api('/task-settings').then(r => ({ ok: true, value: normalizeSettings(r) })).catch(e => ({ ok: false, error: e })),
          api('/agent-availability').then(r => ({
            ok: true,
            value: normalizeList(r, 'availability').map(item => normalizeAvailabilityItem(item)).filter(Boolean)
          })).catch(e => ({ ok: false, error: e }))
        ];
        if (isOwner()) {
          requests.push(
            api('/approvals?status=pending').then(r => ({ ok: true, value: normalizeList(r, 'approvals') })).catch(e => ({ ok: false, error: e })),
            api('/task-events/unread').then(r => ({ ok: true, value: normalizeList(r, 'events', 'task_events') })).catch(e => ({ ok: false, error: e })),
            api('/goal-schedules').then(r => ({ ok: true, value: normalizeList(r, 'schedules', 'goal_schedules') })).catch(e => ({ ok: false, error: e }))
          );
        }

        const results = await Promise.all(requests);
        if (gen !== state.generation) return;

        for (const item of results) {
          if (!item.ok && item.error?.status === 401) {
            reset();
            onUnauthorized();
            return;
          }
        }

        const [tasksRes, settingsRes, availabilityRes, approvalsRes, unreadRes, schedulesRes] = results;
        const failedSecondary = results.find(item => !item.ok && item.error?.status !== 404);
        if (failedSecondary) {
          state.syncError = failedSecondary.error?.message || t('Could not load task board data.');
        }
        if (tasksRes?.ok) state.tasks = tasksRes.value;
        if (settingsRes?.ok) {
          state.settings = settingsRes.value;
          state.settingsLoaded = true;
          if (!state.settingsDirty) {
            state.draftFallbacks = cloneFallbacks(state.settings.fallbacks);
            state.draftProxyAgents = [...state.settings.proxy_agents];
          }
        }
        if (availabilityRes?.ok) {
          state.v2Supported = true;
          state.availability = availabilityRes.value;
        } else if (availabilityRes?.error?.status === 404) {
          state.v2Supported = false;
          state.availability = [];
        }
        if (approvalsRes?.ok) state.approvals = approvalsRes.value;
        else if (!isOwner()) state.approvals = [];
        if (unreadRes?.ok) state.unreadEvents = unreadRes.value;
        else if (!isOwner()) state.unreadEvents = [];
        if (schedulesRes?.ok) state.schedules = schedulesRes.value;
        else if (!isOwner()) state.schedules = [];

        state.lastSyncedAt = Date.now();
        updateNavBadges();

        if (state.selectedGoalId) {
          void loadGoalDetail(state.selectedGoalId);
        }
        if (state.selectedTaskId) {
          void loadTaskDetail(state.selectedTaskId, { silent: Boolean(state.taskDetail) });
        }
      } catch (error) {
        if (gen !== state.generation) return;
        if (error?.status === 401) {
          reset();
          onUnauthorized();
          return;
        }
        if (error?.status === 404) {
          state.backendUnsupported = true;
          state.goals = [];
          state.tasks = [];
          state.approvals = [];
          state.unreadEvents = [];
          state.schedules = [];
          updateNavBadges();
        } else {
          state.syncError = error?.message || t('Could not load task board data.');
        }
      } finally {
        if (gen === state.generation) {
          state.loading = false;
          refreshBtn.disabled = false;
          busyRefresh = null;
          if (state.viewActive) renderAll();
          schedulePoll();
        } else {
          busyRefresh = null;
        }
      }
    })();
    return busyRefresh;
  }

  // --- Polling & realtime refresh ---
  function clearPoll() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  function schedulePoll() {
    clearPoll();
    if (!state.viewActive || state.backendUnsupported || document.hidden || navigator.onLine === false) return;
    // When realtime browser events are connected, realtime pushes trigger refetches.
    // Otherwise poll every 20s while the Tasks view is visible.
    if (state.realtimeConnected) return;
    pollTimer = setTimeout(() => {
      void refreshAll();
    }, 20000);
  }

  function onRealtimeEvent() {
    if (!getMe() || state.backendUnsupported) return;
    clearTimeout(realtimeDebounce);
    realtimeDebounce = setTimeout(() => {
      if (state.viewActive && !document.hidden) {
        void refreshAll();
      } else if (isOwner()) {
        void refreshUnreadOnly();
      }
    }, 400);
  }

  function setRealtimeState(connected) {
    state.realtimeConnected = Boolean(connected);
    schedulePoll();
  }

  function availabilityChanged() {
    if (!state.viewActive) {
      clearPoll();
      return;
    }
    if (!document.hidden && navigator.onLine !== false && !state.backendUnsupported) {
      void refreshAll();
    } else {
      clearPoll();
    }
  }

  // --- Navigation helpers ---
  function switchTab(tab) {
    const ownerOnlyTabs = new Set(['approvals', 'unread', 'schedules']);
    if (!isOwner() && ownerOnlyTabs.has(tab)) tab = 'board';
    state.activeTab = tab;
    renderTabs();
    renderPanelsVisibility();
    if (tab === 'board') renderBoard();
    else if (tab === 'approvals') renderApprovals();
    else if (tab === 'unread') renderUnread();
    else if (tab === 'schedules') renderSchedules();
    else if (tab === 'settings') renderSettings();
  }

  function openTask(taskId) {
    if (!taskId) return;
    state.selectedTaskId = taskId;
    state.taskDetail = null;
    updateHash(`task=${encodeURIComponent(taskId)}`);
    renderDetail();
    if (!state.backendUnsupported) {
      void loadTaskDetail(taskId);
    }
  }

  function closeTaskDetail() {
    state.selectedTaskId = null;
    state.taskDetail = null;
    state.taskDetailError = '';
    state.taskDetailLoading = false;
    updateHash(state.selectedGoalId ? `goal=${encodeURIComponent(state.selectedGoalId)}` : '');
    renderDetail();
  }

  function openGoal(goalId) {
    if (!goalId) return;
    state.selectedTaskId = null;
    state.taskDetail = null;
    state.activeTab = 'board';
    state.selectedGoalId = goalId;
    state.selectedGoalDetail = null;
    updateHash(`goal=${encodeURIComponent(goalId)}`);
    renderAll();
    if (!state.backendUnsupported) {
      void loadGoalDetail(goalId);
    }
  }

  function clearGoalSelection() {
    state.selectedGoalId = null;
    state.selectedGoalDetail = null;
    if (!state.selectedTaskId) updateHash('');
    renderBoard();
  }

  // --- Mutations ---
  async function mutateTask(task, action, body = {}) {
    try {
      await api(`/tasks/${encodeURIComponent(task.id)}/${action}`, {
        method: 'POST',
        data: { ...body, ...(task.version !== undefined ? { expected_version: task.version } : {}) },
        key: nextKey()
      });
      const labels = {
        cancel: '작업을 취소했습니다.',
        pause: '작업을 일시정지했습니다.',
        resume: '작업을 재개했습니다.',
        reassign: '담당자를 변경했습니다.',
        reviewer: t('검토자를 변경했습니다.')
      };
      toast(labels[action] ?? '작업을 업데이트했습니다.');
      await Promise.all([refreshAll(), loadTaskDetail(task.id, { silent: true })]);
    } catch (error) {
      if (error?.status === 409 && (error.code === 'version_conflict' || /version/i.test(error.message || ''))) {
        toast('다른 변경 사항이 먼저 적용되었습니다. 최신 상태로 새로고침했습니다.');
        await Promise.all([refreshAll(), loadTaskDetail(task.id, { silent: true })]);
        return;
      }
      if (error?.status === 400 && error.code === 'reviewer_conflict') {
        toast(t('검토자는 담당자와 달라야 합니다.'));
        return;
      }
      handleError(error);
    }
  }

  async function decideApproval(approvalId, decision) {
    const note = (approvalNotes.get(approvalId) ?? '').trim();
    try {
      await api(`/approvals/${encodeURIComponent(approvalId)}/decision`, {
        method: 'POST',
        data: note ? { decision, note } : { decision },
        key: nextKey()
      });
      approvalNotes.delete(approvalId);
      toast(decision === 'approve' ? '승인했습니다. 에이전트에게 전달됩니다.' : '거절했습니다.');
      await refreshAll();
      if (state.selectedTaskId) await loadTaskDetail(state.selectedTaskId, { silent: true });
    } catch (error) {
      handleError(error);
    }
  }

  async function markUnreadRead(upToSeq) {
    if (!isOwner() || !upToSeq) return;
    try {
      await api('/task-events/read', {
        method: 'POST',
        data: { up_to_seq: upToSeq },
        key: nextKey()
      });
      state.unreadEvents = state.unreadEvents.filter(ev => Number(ev.seq) > upToSeq);
      updateNavBadges();
      toast('알림을 읽음 처리했습니다.');
      renderTabs();
      renderAlertStrip();
      renderUnread();
    } catch (error) {
      handleError(error);
    }
  }

  async function cancelGoal(goal) {
    if (!isOwner() || !goal) return;
    if (!confirm('이 목표와 진행 중인 하위 작업을 모두 취소할까요?')) return;
    try {
      await api(`/goals/${encodeURIComponent(goal.id)}/cancel`, { method: 'POST', data: {}, key: nextKey() });
      toast('목표를 취소했습니다.');
      await refreshAll();
    } catch (error) {
      handleError(error);
    }
  }

  // --- Rendering ---
  function renderHeader() {
    pausedPill.hidden = state.backendUnsupported || !state.settings.paused;
    quickUnpauseBtn.hidden = state.backendUnsupported || !state.settings.paused || !isOwner();
    const unreadCount = state.unreadEvents.length;
    unreadJumpBtn.hidden = state.backendUnsupported || !isOwner();
    unreadJumpBtn.textContent = unreadCount > 0 ? `알림 (${unreadCount > 99 ? '99+' : unreadCount})` : '알림';
    unreadJumpBtn.classList.toggle('tb-has-unread', unreadCount > 0);
    syncStamp.textContent = state.backendUnsupported
      ? ''
      : state.lastSyncedAt
        ? `업데이트 ${formatShortTime(state.lastSyncedAt)}`
        : state.loading ? '불러오는 중…' : '';
  }

  function renderComposer() {
    const show = isOwner() && !state.backendUnsupported;
    composerCard.hidden = !show;
    if (!show) return;
    composerPmInfo.replaceChildren();
    if (state.settings.pm_id) {
      const pm = principalById(state.settings.pm_id);
      const pill = el('span', 'tb-pill tb-tone-indigo', `PM: ${pm ? pm.name : state.settings.pm_id}`);
      composerPmInfo.append(pill);
    } else if (state.settingsLoaded) {
      const warn = el('span', 'tb-pill tb-tone-amber', 'PM 미지정');
      const jump = button('설정에서 지정', 'text-button tb-inline-link', () => switchTab('settings'));
      composerPmInfo.append(warn, jump);
    }
    composerHint.textContent = state.settings.paused
      ? '전체 일시정지 상태입니다. 목표 생성 후 일시정지를 해제하면 작업이 시작됩니다.'
      : '목표를 전송하면 PM 에이전트와의 대화로 전달되어 자동으로 작업이 계획됩니다.';
  }

  function renderAlertStrip() {
    if (state.backendUnsupported || !isOwner() || state.activeTab !== 'board') {
      alertStrip.hidden = true;
      return;
    }
    const items = [];
    if (state.approvals.length > 0) {
      items.push(button(`승인 대기 ${state.approvals.length}건 확인 →`, 'tb-alert-chip tb-tone-amber', () => switchTab('approvals')));
    }
    if (state.unreadEvents.length > 0) {
      items.push(button(`읽지 않은 알림 ${state.unreadEvents.length}건 →`, 'tb-alert-chip tb-tone-indigo', () => switchTab('unread')));
    }
    alertStrip.replaceChildren(...items);
    alertStrip.hidden = items.length === 0;
  }

  function renderTabs() {
    if (state.backendUnsupported) {
      tabsBar.hidden = true;
      return;
    }
    tabsBar.hidden = false;
    const owner = isOwner();
    const defs = [
      { id: 'board', label: '보드', count: state.tasks.length },
      ...(owner ? [
        { id: 'approvals', label: '승인', count: state.approvals.length, urgent: state.approvals.length > 0 },
        { id: 'unread', label: '알림', count: state.unreadEvents.length, urgent: state.unreadEvents.length > 0 },
        { id: 'schedules', label: '예약', count: state.schedules.length }
      ] : []),
      { id: 'settings', label: '설정', count: null }
    ];
    tabsBar.replaceChildren();
    for (const def of defs) {
      const tabBtn = button('', 'tb-tab', () => switchTab(def.id));
      tabBtn.setAttribute('role', 'tab');
      tabBtn.setAttribute('aria-selected', String(state.activeTab === def.id));
      tabBtn.dataset.tab = def.id;
      tabBtn.append(el('span', '', def.label));
      if (def.count !== null && def.count > 0) {
        const countBadge = el('span', `tb-tab-badge${def.urgent ? ' is-urgent' : ''}`, def.count > 99 ? '99+' : String(def.count));
        tabBtn.append(countBadge);
      }
      tabsBar.append(tabBtn);
    }
  }

  function renderPanelsVisibility() {
    const blocked = state.backendUnsupported;
    workspaceBody.hidden = blocked;
    boardPanel.hidden = blocked || state.activeTab !== 'board';
    approvalsPanel.hidden = blocked || state.activeTab !== 'approvals';
    unreadPanel.hidden = blocked || state.activeTab !== 'unread';
    schedulesPanel.hidden = blocked || state.activeTab !== 'schedules';
    settingsPanel.hidden = blocked || state.activeTab !== 'settings';
  }

  function renderTaskCard(task) {
    const card = el('button', 'tb-task-card');
    card.type = 'button';
    card.dataset.taskId = task.id;
    if (task.id === state.selectedTaskId) card.classList.add('is-selected');
    card.addEventListener('click', () => openTask(task.id));

    const top = el('div', 'tb-task-card-top');
    const title = el('strong', 'tb-task-title', task.title || task.id);
    title.dataset.userContent = '';
    top.append(title);
    if (task.role) {
      const role = el('span', 'tb-chip', task.role);
      role.dataset.userContent = '';
      top.append(role);
    }
    card.append(top);

    const badges = deriveTaskBadges(task, eventsForTask(task), principalName);
    if (badges.length > 0) {
      const badgeRow = el('div', 'tb-task-badges');
      for (const badge of badges) {
        const label = badge.kind === 'proxy' ? t(badge.labelKey, badge.proxyName) : t(badge.labelKey);
        const pill = el('span', `tb-pill tb-tone-${badge.tone}`, label);
        pill.dataset.badge = badge.kind;
        badgeRow.append(pill);
      }
      card.append(badgeRow);
    }

    const snippetText = task.last_report || task.result_summary || task.description || '';
    if (snippetText) {
      const snippet = el('p', 'tb-task-snippet', snippetText);
      snippet.dataset.userContent = '';
      card.append(snippet);
    }

    const meta = el('div', 'tb-task-meta');
    const assignee = principalById(task.assignee_id);
    const who = el('span', 'tb-task-assignee');
    if (assignee && avatar) {
      const av = avatar(assignee);
      av.classList.add('tb-mini-avatar');
      who.append(av);
    }
    const assigneeName = el('span', '', principalName(task.assignee_id));
    assigneeName.dataset.userContent = '';
    who.append(assigneeName);
    meta.append(who);

    const tags = el('div', 'tb-task-tags');
    if (task.reviewer_id) tags.append(el('span', 'tb-chip', `검토 ${principalName(task.reviewer_id)}`));
    const deps = parseJsonArray(task.depends_on);
    if (deps.length > 0) tags.append(el('span', 'tb-chip', `선행 ${deps.length}`));
    if (Number(task.attempt) > 1) tags.append(el('span', 'tb-chip tb-tone-amber', `시도 #${task.attempt}`));
    meta.append(tags);
    card.append(meta);

    const foot = el('div', 'tb-task-foot');
    foot.append(el('code', 'tb-id', task.id), el('time', '', formatShortTime(task.updated_at || task.created_at)));
    card.append(foot);
    return card;
  }

  function renderBoard() {
    boardPanel.replaceChildren();

    // 0. Unavailable agents banner (v2 only)
    if (state.v2Supported) {
      const unavailable = state.availability.filter(item => item.effective_state !== 'available');
      if (unavailable.length > 0) {
        const banner = el('section', 'tb-banner tb-banner-warn tb-unavail-banner');
        banner.dataset.v2Section = 'unavailable-banner';
        banner.setAttribute('role', 'status');
        const head = el('div', 'tb-unavail-head');
        head.append(el('strong', '', t('사용 불가 에이전트 ({0})', unavailable.length)));
        if (isOwner()) {
          head.append(button(t('상태 관리 →'), 'text-button tb-inline-link', () => switchTab('settings')));
        }
        banner.append(head);

        const list = el('ul', 'tb-unavail-list');
        for (const item of unavailable) {
          const li = el('li', 'tb-unavail-row');
          const meta = availabilityStateMeta(item.effective_state);
          const nameEl = el('strong', '', item.name || principalName(item.principal_id));
          nameEl.dataset.userContent = '';
          li.append(nameEl, el('span', `tb-pill tb-tone-${meta.tone}`, t(meta.label)));
          if (item.until) li.append(el('span', 'fine', t('복귀 예정 {0}', formatTime(item.until))));
          if (item.reason) {
            const reasonEl = el('span', 'fine tb-unavail-reason', item.reason);
            reasonEl.dataset.userContent = '';
            li.append(reasonEl);
          }
          list.append(li);
        }
        banner.append(list);
        boardPanel.append(banner);
      }
    }

    // 1. Goals section
    const goalsSection = el('section', 'tb-section');
    const goalsHead = el('div', 'tb-section-head');
    goalsHead.append(el('h2', '', '목표 목록'));
    const goalFilters = el('div', 'tb-filter-pills');
    for (const [key, label] of [['all', '전체'], ['open', '진행'], ['done', '완료'], ['closed', '취소/실패']]) {
      const b = button(label, 'tb-filter-pill', () => { state.goalFilter = key; renderBoard(); });
      b.setAttribute('aria-pressed', String(state.goalFilter === key));
      goalFilters.append(b);
    }
    goalsHead.append(goalFilters);
    goalsSection.append(goalsHead);

    const visibleGoals = state.goals.filter(g => {
      if (state.goalFilter === 'open') return g.status === 'planning' || g.status === 'active';
      if (state.goalFilter === 'done') return g.status === 'done';
      if (state.goalFilter === 'closed') return g.status === 'cancelled' || g.status === 'failed';
      return true;
    });

    if (visibleGoals.length === 0) {
      goalsSection.append(el('p', 'tb-empty', state.loading ? '목표를 불러오는 중…' : '표시할 목표가 없습니다. 위에서 첫 목표를 보내보세요.'));
    } else {
      const goalGrid = el('div', 'tb-goal-list');
      for (const goal of visibleGoals) {
        const prog = computeGoalProgress(goal, state.tasks);
        const st = goalStatusMeta(goal.status);
        const card = el('article', `tb-goal-card${state.selectedGoalId === goal.id ? ' is-selected' : ''}`);
        const top = el('div', 'tb-goal-card-top');
        top.append(el('span', `tb-pill tb-tone-${st.tone}`, st.label));
        top.append(el('span', 'tb-goal-progress-text', prog.total > 0 ? `${prog.done}/${prog.total} 완료` : '작업 계획 대기'));
        card.append(top);

        const bodyBtn = el('button', 'tb-goal-card-btn');
        bodyBtn.type = 'button';
        bodyBtn.addEventListener('click', () => {
          if (state.selectedGoalId === goal.id) clearGoalSelection();
          else openGoal(goal.id);
        });
        const textEl = el('p', 'tb-goal-text', goal.text);
        textEl.dataset.userContent = '';
        bodyBtn.append(textEl);
        card.append(bodyBtn);

        const bar = el('div', 'tb-progress-bar');
        const fill = el('div', 'tb-progress-fill');
        const pct = prog.total > 0 ? Math.round((prog.done / prog.total) * 100) : (goal.status === 'done' ? 100 : 0);
        fill.style.width = `${pct}%`;
        bar.append(fill);
        card.append(bar);

        const foot = el('div', 'tb-goal-foot');
        foot.append(
          el('span', 'fine', `PM: ${principalName(goal.pm_id)}`),
          el('time', 'fine', formatTime(goal.created_at))
        );
        card.append(foot);
        goalGrid.append(card);
      }
      goalsSection.append(goalGrid);
    }
    boardPanel.append(goalsSection);

    // Selected Goal Detail Banner (if filtering by a goal)
    if (state.selectedGoalId) {
      const goal = state.selectedGoalDetail?.goal ?? state.goals.find(g => g.id === state.selectedGoalId);
      if (goal) {
        const detailCard = el('section', 'tb-card tb-goal-banner');
        const gTop = el('div', 'tb-goal-banner-top');
        const st = goalStatusMeta(goal.status);
        const heading = el('div', 'tb-goal-banner-heading');
        heading.append(el('span', `tb-pill tb-tone-${st.tone}`, st.label), el('code', 'tb-id', goal.id));
        const actions = el('div', 'tb-goal-banner-actions');
        if (goal.thread_id) {
          actions.append(button('PM 대화 열기', 'secondary tb-btn-compact', () => openThread(goal.thread_id)));
        }
        if (isOwner() && (goal.status === 'planning' || goal.status === 'active')) {
          actions.append(button('목표 취소', 'secondary tb-btn-compact tb-danger', () => void cancelGoal(goal)));
        }
        actions.append(button('필터 해제', 'secondary tb-btn-compact', clearGoalSelection));
        gTop.append(heading, actions);
        detailCard.append(gTop);

        const fullText = el('p', 'tb-goal-banner-text', goal.text);
        fullText.dataset.userContent = '';
        detailCard.append(fullText);
        if (goal.summary) {
          const summaryBox = el('div', 'tb-summary-box');
          summaryBox.append(el('strong', '', '최종 요약'), el('p', '', goal.summary));
          summaryBox.dataset.userContent = '';
          detailCard.append(summaryBox);
        }
        boardPanel.append(detailCard);
      }
    }

    // 2. Board section grouped by status columns
    const boardSection = el('section', 'tb-section');
    const boardHead = el('div', 'tb-section-head');
    const boardTitle = el('h2', '', state.selectedGoalId ? '선택한 목표의 작업' : '상태별 작업 보드');
    boardHead.append(boardTitle);

    const filterBar = el('div', 'tb-board-filters');
    const assigneeSelect = el('select', 'tb-select-compact');
    assigneeSelect.setAttribute('aria-label', '담당자 필터');
    assigneeSelect.append(new Option('모든 담당자', ''));
    const seenAssignees = new Set();
    for (const p of getPrincipals().filter(p => p.kind === 'agent')) {
      seenAssignees.add(p.id);
      assigneeSelect.append(new Option(p.name, p.id));
    }
    for (const t of state.tasks) {
      if (t.assignee_id && !seenAssignees.has(t.assignee_id)) {
        seenAssignees.add(t.assignee_id);
        assigneeSelect.append(new Option(principalName(t.assignee_id), t.assignee_id));
      }
    }
    assigneeSelect.value = state.assigneeFilter;
    assigneeSelect.addEventListener('change', () => {
      state.assigneeFilter = assigneeSelect.value;
      renderBoard();
    });
    filterBar.append(assigneeSelect);
    boardHead.append(filterBar);
    boardSection.append(boardHead);

    const baseTasks = state.selectedGoalId
      ? (state.selectedGoalDetail?.tasks?.length
        ? state.selectedGoalDetail.tasks
        : state.tasks.filter(t => t.goal_id === state.selectedGoalId))
      : state.tasks;

    const filteredTasks = baseTasks.filter(t => !state.assigneeFilter || t.assignee_id === state.assigneeFilter);
    const columns = groupTasksByStatus(filteredTasks);

    if (filteredTasks.length === 0) {
      boardSection.append(el('p', 'tb-empty', state.loading ? '작업을 불러오는 중…' : '표시할 작업이 없습니다.'));
    } else {
      const boardGrid = el('div', 'tb-board-columns');
      for (const col of columns) {
        const colEl = el('section', `tb-column tb-col-${col.key}`);
        const colHead = el('header', 'tb-column-head');
        colHead.append(
          el('span', `tb-status-dot tb-tone-${col.tone}`),
          el('h3', '', col.label),
          el('span', 'tb-column-count', String(col.tasks.length))
        );
        colEl.append(colHead);
        const colBody = el('div', 'tb-column-body');
        if (col.tasks.length === 0) {
          colBody.append(el('p', 'tb-column-empty', '작업 없음'));
        } else {
          for (const task of col.tasks) {
            colBody.append(renderTaskCard(task));
          }
        }
        colEl.append(colBody);
        boardGrid.append(colEl);
      }
      boardSection.append(boardGrid);
    }

    boardPanel.append(boardSection);
  }

  function renderApprovalCard(approval, { showTaskLink = true } = {}) {
    const card = el('article', `tb-card tb-approval-card is-${approval.status || 'pending'}`);
    const cat = approvalCategoryMeta(approval.category);
    const top = el('div', 'tb-approval-top');
    top.append(
      el('span', `tb-pill tb-tone-${cat.tone}`, cat.label),
      el('span', 'fine', `요청: ${principalName(approval.requester_id)} · ${formatTime(approval.created_at)}`)
    );
    card.append(top);

    if (showTaskLink && approval.task_id) {
      const task = state.tasks.find(t => t.id === approval.task_id);
      const taskBtn = button(`작업: ${task?.title || approval.task_id} →`, 'text-button tb-approval-task-link', () => openTask(approval.task_id));
      taskBtn.dataset.userContent = '';
      card.append(taskBtn);
    }

    const reason = el('p', 'tb-approval-reason', approval.reason || '(사유 없음)');
    reason.dataset.userContent = '';
    card.append(reason);

    if (approval.detail) {
      const detail = el('pre', 'tb-approval-detail', approval.detail);
      detail.dataset.userContent = '';
      card.append(detail);
    }

    // Binding: what exactly is approved (attempt, target, effect, expiry).
    const binding = approvalBinding(approval);
    if (binding.length) {
      const list = el('dl', 'tb-approval-binding');
      for (const [label, value] of binding) {
        const row = el('div');
        const dd = el('dd', '', value); dd.dataset.userContent = '';
        row.append(el('dt', '', label), dd);
        list.append(row);
      }
      card.append(list);
    }
    const cardState = approvalCardState(approval);
    if (cardState.label && (cardState.state === 'expired' || cardState.state === 'superseded')) {
      card.append(el('p', `tb-approval-state tb-tone-${cardState.tone}`, cardState.label));
    }

    if (approval.status === 'pending' && cardState.state === 'pending' && isOwner()) {
      const controls = el('div', 'tb-approval-controls');
      const noteInput = el('input', 'tb-approval-note');
      noteInput.type = 'text';
      noteInput.maxLength = 4000;
      noteInput.placeholder = '승인/거절 메모 (선택)';
      noteInput.setAttribute('aria-label', '승인 또는 거절 메모');
      noteInput.value = approvalNotes.get(approval.id) ?? '';
      noteInput.addEventListener('input', () => approvalNotes.set(approval.id, noteInput.value));

      const btnRow = el('div', 'tb-btn-row');
      const approveBtn = button('승인', 'primary', async () => {
        approveBtn.disabled = rejectBtn.disabled = true;
        try { await decideApproval(approval.id, 'approve'); }
        finally { approveBtn.disabled = rejectBtn.disabled = false; }
      });
      const rejectBtn = button('거절', 'secondary tb-danger', async () => {
        approveBtn.disabled = rejectBtn.disabled = true;
        try { await decideApproval(approval.id, 'reject'); }
        finally { approveBtn.disabled = rejectBtn.disabled = false; }
      });
      btnRow.append(approveBtn, rejectBtn);
      controls.append(noteInput, btnRow);
      card.append(controls);
    } else if (approval.status && approval.status !== 'pending') {
      const decidedLabel = approval.status === 'approved' ? '승인됨' : '거절됨';
      const tone = approval.status === 'approved' ? 'green' : 'red';
      const foot = el('div', 'tb-approval-decided');
      foot.append(el('span', `tb-pill tb-tone-${tone}`, decidedLabel));
      if (approval.decided_at) foot.append(el('span', 'fine', formatTime(approval.decided_at)));
      if (approval.note) {
        const noteEl = el('p', 'fine', `메모: ${approval.note}`);
        noteEl.dataset.userContent = '';
        foot.append(noteEl);
      }
      card.append(foot);
    }
    // The decision and the actual effect are separate results.
    const effect = approvalEffectState(approval);
    if (effect) {
      const row = el('div', 'tb-approval-effect');
      row.append(el('span', 'fine', '실제 실행 결과'), el('span', `tb-pill tb-tone-${effect.tone}`, effect.label));
      if (approval.effect_reported_at) row.append(el('span', 'fine', formatTime(approval.effect_reported_at)));
      if (approval.effect_detail) { const d = el('p', 'fine', approval.effect_detail); d.dataset.userContent = ''; row.append(d); }
      card.append(row);
    }
    return card;
  }

  function renderApprovals() {
    // Avoid clobbering focus while the owner is typing an approval note.
    if (approvalsPanel.contains(document.activeElement) && document.activeElement?.classList?.contains('tb-approval-note')) {
      return;
    }
    approvalsPanel.replaceChildren();
    const head = el('div', 'tb-section-head');
    head.append(el('h2', '', `승인 대기열 (${state.approvals.length})`));
    approvalsPanel.append(head);

    if (state.approvals.length === 0) {
      approvalsPanel.append(el('p', 'tb-empty', '대기 중인 승인 요청이 없습니다.'));
      return;
    }
    const list = el('div', 'tb-stack');
    for (const approval of state.approvals) {
      list.append(renderApprovalCard(approval, { showTaskLink: true }));
    }
    approvalsPanel.append(list);
  }

  function renderUnread() {
    unreadPanel.replaceChildren();
    const head = el('div', 'tb-section-head');
    head.append(el('h2', '', `읽지 않은 알림 (${state.unreadEvents.length})`));
    if (isOwner() && state.unreadEvents.length > 0) {
      const maxSeq = Math.max(...state.unreadEvents.map(e => Number(e.seq) || 0));
      head.append(button('모두 읽음 처리', 'primary tb-btn-compact', () => void markUnreadRead(maxSeq)));
    }
    unreadPanel.append(head);

    if (state.unreadEvents.length === 0) {
      unreadPanel.append(el('p', 'tb-empty', '읽지 않은 작업 알림이 없습니다.'));
      return;
    }

    const list = el('div', 'tb-stack');
    const ordered = [...state.unreadEvents].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0));
    for (const ev of ordered) {
      const card = el('article', 'tb-card tb-event-card');
      const top = el('div', 'tb-event-top');
      top.append(
        el('span', 'tb-pill tb-tone-indigo', eventKindLabel(ev.kind)),
        el('strong', '', principalName(ev.actor_id)),
        el('time', 'fine', formatTime(ev.created_at))
      );
      card.append(top);
      if (ev.body) {
        const body = el('p', 'tb-event-body', ev.body);
        body.dataset.userContent = '';
        card.append(body);
      }
      const actions = el('div', 'tb-event-actions');
      if (ev.task_id) actions.append(button(`작업 보기 (${ev.task_id})`, 'secondary tb-btn-compact', () => openTask(ev.task_id)));
      if (ev.goal_id) actions.append(button(`목표 보기 (${ev.goal_id})`, 'secondary tb-btn-compact', () => openGoal(ev.goal_id)));
      if (isOwner() && ev.seq) {
        actions.append(button('여기까지 읽음', 'text-button tb-inline-link', () => void markUnreadRead(Number(ev.seq))));
      }
      if (actions.childNodes.length) card.append(actions);
      list.append(card);
    }
    unreadPanel.append(list);
  }

  function renderSchedules() {
    schedulesListEl.replaceChildren();
    scheduleCreateCard.hidden = !isOwner();
    if (state.schedules.length === 0) {
      schedulesListEl.append(el('p', 'tb-empty', '등록된 반복 목표 예약이 없습니다.'));
      return;
    }
    for (const sched of state.schedules) {
      const enabled = Boolean(sched.enabled);
      const card = el('article', 'tb-schedule-item');
      const top = el('div', 'tb-schedule-item-top');
      top.append(
        el('span', `tb-pill tb-tone-${enabled ? 'green' : 'muted'}`, enabled ? '활성' : '일시정지'),
        el('span', 'tb-chip', `매 ${sched.every_hours}시간`),
        el('span', 'fine', `다음 실행: ${formatTime(sched.next_run_at)}`)
      );
      card.append(top);

      if (state.editingScheduleId === sched.id && isOwner()) {
        const editForm = el('form', 'tb-schedule-edit');
        const txt = el('textarea');
        txt.rows = 2;
        txt.maxLength = 4000;
        txt.required = true;
        txt.value = sched.text || '';
        const hrs = el('input');
        hrs.type = 'number';
        hrs.min = '1';
        hrs.value = String(sched.every_hours || 24);
        const row = el('div', 'tb-btn-row');
        const save = el('button', 'primary tb-btn-compact', '저장');
        save.type = 'submit';
        const cancel = button('취소', 'secondary tb-btn-compact', () => { state.editingScheduleId = null; renderSchedules(); });
        row.append(save, cancel);
        editForm.append(txt, hrs, row);
        editForm.addEventListener('submit', async e => {
          e.preventDefault();
          const newText = txt.value.trim();
          const newHours = Math.floor(Number(hrs.value));
          if (!newText || !Number.isFinite(newHours) || newHours < 1) return;
          save.disabled = true;
          try {
            await api(`/goal-schedules/${encodeURIComponent(sched.id)}`, {
              method: 'PATCH',
              data: { text: newText, every_hours: newHours },
              key: nextKey()
            });
            state.editingScheduleId = null;
            toast('예약을 수정했습니다.');
            await refreshSchedules();
            renderSchedules();
          } catch (error) {
            handleError(error);
          } finally {
            save.disabled = false;
          }
        });
        card.append(editForm);
      } else {
        const text = el('p', 'tb-schedule-text', sched.text);
        text.dataset.userContent = '';
        card.append(text);

        if (isOwner()) {
          const actions = el('div', 'tb-btn-row');
          const toggleBtn = button(enabled ? '일시정지' : '활성화', 'secondary tb-btn-compact', async () => {
            toggleBtn.disabled = true;
            try {
              await api(`/goal-schedules/${encodeURIComponent(sched.id)}`, {
                method: 'PATCH',
                data: { enabled: !enabled },
                key: nextKey()
              });
              toast(enabled ? '예약을 일시정지했습니다.' : '예약을 활성화했습니다.');
              await refreshSchedules();
              renderSchedules();
            } catch (error) {
              handleError(error);
            } finally {
              toggleBtn.disabled = false;
            }
          });
          const editBtn = button('수정', 'secondary tb-btn-compact', () => {
            state.editingScheduleId = sched.id;
            renderSchedules();
          });
          const delBtn = button('삭제', 'secondary tb-btn-compact tb-danger', async () => {
            if (!confirm('이 반복 목표 예약을 삭제할까요?')) return;
            delBtn.disabled = true;
            try {
              await api(`/goal-schedules/${encodeURIComponent(sched.id)}`, { method: 'DELETE', key: nextKey() });
              toast('예약을 삭제했습니다.');
              await refreshSchedules();
              renderSchedules();
            } catch (error) {
              handleError(error);
            } finally {
              delBtn.disabled = false;
            }
          });
          actions.append(toggleBtn, editBtn, delBtn);
          card.append(actions);
        }
      }
      schedulesListEl.append(card);
    }
  }

  function renderAvailabilityList() {
    availabilityHeading.textContent = t('에이전트 상태');
    availabilityDesc.textContent = t('에이전트의 작업 가능 상태를 관리합니다. 한도 또는 오프라인으로 변경하면 대체 담당자에게 자동 인계됩니다.');
    availabilityCard.hidden = !state.v2Supported;
    if (!state.v2Supported) return;
    if (availabilityCard.contains(document.activeElement)) return;

    availabilityListEl.replaceChildren();
    if (state.availability.length === 0) {
      availabilityListEl.append(el('p', 'tb-empty', t('등록된 에이전트가 없습니다.')));
      return;
    }

    for (const item of state.availability) {
      const card = el('article', 'tb-avail-item');
      card.dataset.principalId = item.principal_id;

      const top = el('div', 'tb-avail-top');
      const nameEl = el('strong', 'tb-avail-name', item.name || principalName(item.principal_id));
      nameEl.dataset.userContent = '';
      const meta = availabilityStateMeta(item.effective_state);
      const chip = el('span', `tb-pill tb-tone-${meta.tone}`, t(meta.label));
      chip.dataset.state = item.effective_state;
      top.append(nameEl, chip);
      if (item.until) {
        top.append(el('span', 'fine tb-avail-until', t('해제 예정: {0}', formatTime(item.until))));
      }
      card.append(top);

      if (item.reason) {
        const reasonEl = el('p', 'fine tb-avail-reason', item.reason);
        reasonEl.dataset.userContent = '';
        card.append(reasonEl);
      }

      if (canEditAvailability(item)) {
        const form = el('form', 'tb-avail-controls');
        form.dataset.principalId = item.principal_id;

        const stateSelect = el('select', 'tb-select-compact');
        stateSelect.name = 'state';
        stateSelect.dataset.control = 'avail-state';
        stateSelect.setAttribute('aria-label', t('{0} 상태', item.name || item.principal_id));
        for (const st of ['available', 'limited', 'offline']) {
          stateSelect.append(new Option(t(availabilityStateMeta(st).label), st));
        }
        stateSelect.value = item.effective_state;

        const untilInput = el('input');
        untilInput.type = 'datetime-local';
        untilInput.name = 'until';
        untilInput.dataset.control = 'avail-until';
        untilInput.setAttribute('aria-label', t('복귀 예정 시각 (선택)'));
        untilInput.value = item.until ? toDateTimeLocalValue(item.until) : '';

        const reasonInput = el('input');
        reasonInput.type = 'text';
        reasonInput.name = 'reason';
        reasonInput.maxLength = 400;
        reasonInput.dataset.control = 'avail-reason';
        reasonInput.placeholder = t('사유 (예: 5시간 한도 초과)');
        reasonInput.setAttribute('aria-label', t('상태 변경 사유'));
        reasonInput.value = item.reason ?? '';

        const syncDisabled = () => {
          const isAvail = stateSelect.value === 'available';
          untilInput.disabled = isAvail;
          reasonInput.disabled = isAvail;
        };
        syncDisabled();
        stateSelect.addEventListener('change', syncDisabled);

        const applyBtn = el('button', 'secondary tb-btn-compact', t('상태 적용'));
        applyBtn.type = 'submit';
        applyBtn.dataset.action = 'save-availability';

        form.addEventListener('submit', async event => {
          event.preventDefault();
          const nextState = stateSelect.value;
          let nextUntil = null;
          if (nextState !== 'available' && untilInput.value && untilInput.value.trim()) {
            const parsed = new Date(untilInput.value.trim());
            if (!Number.isNaN(parsed.getTime())) nextUntil = parsed.toISOString();
          }
          const nextReason = nextState !== 'available' && reasonInput.value.trim() ? reasonInput.value.trim() : null;
          applyBtn.disabled = true;
          try {
            await api(`/agent-availability/${encodeURIComponent(item.principal_id)}`, {
              method: 'PUT',
              data: { state: nextState, until: nextUntil, reason: nextReason },
              key: nextKey()
            });
            toast(t('{0} 상태를 업데이트했습니다.', item.name || item.principal_id));
            await refreshAll();
          } catch (error) {
            handleError(error);
          } finally {
            applyBtn.disabled = false;
          }
        });

        form.append(stateSelect, untilInput, reasonInput, applyBtn);
        card.append(form);
      }

      availabilityListEl.append(card);
    }
  }

  function renderFallbackEditor(agents, owner) {
    fallbackListEl.replaceChildren();
    if (agents.length === 0) {
      fallbackListEl.append(el('p', 'fine', t('등록된 에이전트가 없습니다.')));
      return;
    }

    for (const agent of agents) {
      const row = el('div', 'tb-fallback-row');
      row.dataset.agentId = agent.id;

      const nameEl = el('span', 'tb-fallback-agent', agent.name);
      nameEl.dataset.userContent = '';
      row.append(nameEl);

      const current = Array.isArray(state.draftFallbacks[agent.id]) ? state.draftFallbacks[agent.id] : [];
      const chipsWrap = el('div', 'tb-fallback-chips');
      if (current.length === 0) {
        chipsWrap.append(el('span', 'fine', t('대체 담당 없음')));
      } else {
        current.forEach((targetId, idx) => {
          const chip = el('span', 'tb-fallback-chip');
          chip.dataset.fallbackId = targetId;
          const label = el('span', 'tb-fallback-chip-name', `${idx + 1}. ${principalName(targetId)}`);
          label.dataset.userContent = '';
          chip.append(label);

          if (owner) {
            const upBtn = button('↑', 'tb-chip-btn', () => {
              if (idx <= 0) return;
              const next = [...current];
              [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
              state.draftFallbacks[agent.id] = next;
              state.settingsDirty = true;
              settingsStatus.textContent = '';
              renderFallbackEditor(agents, owner);
            });
            upBtn.dataset.action = 'fallback-up';
            upBtn.setAttribute('aria-label', t('위로 이동'));
            upBtn.disabled = idx === 0;

            const downBtn = button('↓', 'tb-chip-btn', () => {
              if (idx >= current.length - 1) return;
              const next = [...current];
              [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
              state.draftFallbacks[agent.id] = next;
              state.settingsDirty = true;
              settingsStatus.textContent = '';
              renderFallbackEditor(agents, owner);
            });
            downBtn.dataset.action = 'fallback-down';
            downBtn.setAttribute('aria-label', t('아래로 이동'));
            downBtn.disabled = idx === current.length - 1;

            const rmBtn = button('×', 'tb-chip-btn', () => {
              const next = current.filter(id => id !== targetId);
              if (next.length > 0) state.draftFallbacks[agent.id] = next;
              else delete state.draftFallbacks[agent.id];
              state.settingsDirty = true;
              settingsStatus.textContent = '';
              renderFallbackEditor(agents, owner);
            });
            rmBtn.dataset.action = 'fallback-remove';
            rmBtn.setAttribute('aria-label', t('제거'));

            chip.append(upBtn, downBtn, rmBtn);
          }
          chipsWrap.append(chip);
        });
      }
      row.append(chipsWrap);

      if (owner && current.length < 6) {
        const candidates = agents.filter(other => other.id !== agent.id && !current.includes(other.id));
        if (candidates.length > 0) {
          const addRow = el('div', 'tb-fallback-add');
          const select = el('select', 'tb-select-compact');
          select.dataset.control = 'fallback-add-select';
          select.setAttribute('aria-label', t('{0} 대체 담당 추가', agent.name));
          select.append(new Option(t('대체 에이전트 선택…'), ''));
          for (const candidate of candidates) {
            select.append(new Option(candidate.name, candidate.id));
          }
          const addBtn = button(t('추가'), 'secondary tb-btn-compact', () => {
            const chosen = select.value;
            if (!chosen || chosen === agent.id || current.includes(chosen) || current.length >= 6) return;
            state.draftFallbacks[agent.id] = [...current, chosen];
            state.settingsDirty = true;
            settingsStatus.textContent = '';
            renderFallbackEditor(agents, owner);
          });
          addBtn.dataset.action = 'fallback-add';
          addRow.append(select, addBtn);
          row.append(addRow);
        }
      }

      fallbackListEl.append(row);
    }
  }

  function renderProxyAgentsEditor(agents, owner) {
    proxyListEl.replaceChildren();
    if (agents.length === 0) {
      proxyListEl.append(el('p', 'fine', t('등록된 에이전트가 없습니다.')));
      return;
    }
    const selected = new Set(state.draftProxyAgents);
    for (const agent of agents) {
      const opt = el('label', 'tb-proxy-option');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.value = agent.id;
      cb.dataset.control = 'proxy-agent';
      cb.checked = selected.has(agent.id);
      cb.disabled = !owner;
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(agent.id);
        else selected.delete(agent.id);
        state.draftProxyAgents = [...selected];
        state.settingsDirty = true;
        settingsStatus.textContent = '';
      });
      const labelSpan = el('span', '', agent.name);
      labelSpan.dataset.userContent = '';
      opt.append(cb, labelSpan);
      proxyListEl.append(opt);
    }
  }

  function renderSettings() {
    const owner = isOwner();
    const agents = knownAgents();
    const currentValue = state.settingsDirty ? pmSelect.value : (state.settings.pm_id ?? '');

    pmSelect.replaceChildren(new Option('(미지정)', ''));
    const included = new Set();
    for (const agent of agents) {
      included.add(agent.id);
      pmSelect.append(new Option(agent.name, agent.id));
    }
    if (state.settings.pm_id && !included.has(state.settings.pm_id)) {
      pmSelect.append(new Option(`${principalName(state.settings.pm_id)} (비활성)`, state.settings.pm_id));
    }
    pmSelect.value = currentValue;

    if (!state.settingsDirty) {
      pauseCheckbox.checked = Boolean(state.settings.paused);
      capInput.value = String(state.settings.daily_task_cap ?? 20);
      handoffInput.value = String(state.settings.handoff_minutes ?? 60);
      state.draftFallbacks = cloneFallbacks(state.settings.fallbacks);
      state.draftProxyAgents = [...state.settings.proxy_agents];
    }

    pmSelect.disabled = !owner;
    pauseCheckbox.disabled = !owner;
    capInput.disabled = !owner;
    handoffInput.disabled = !owner;
    settingsSaveBtn.hidden = !owner;
    settingsReadOnlyNotice.hidden = owner;

    renderAvailabilityList();

    v2SettingsWrap.hidden = !state.v2Supported;
    if (state.v2Supported) {
      handoffLabelText.textContent = t('진행 중 작업 인계 기준 (분)');
      handoffHint.textContent = t('에이전트 복귀 예정 시각이 이 시간보다 많이 남았거나 미정이면 진행 중인 작업을 대체 담당자에게 자동 인계합니다.');
      fallbacksHeading.textContent = t('대체 담당');
      fallbacksHint.textContent = t('에이전트가 한도/오프라인 상태일 때 순서대로 대체 투입할 에이전트를 지정합니다 (최대 6명, 미지정 에이전트는 자동 선택되지 않음).');
      proxyHeading.textContent = t('대리 제출 에이전트');
      proxyHint.textContent = t('CLI가 없는 호스팅 봇(Muse, Grok, Dots 등)을 선택하면 배정 메시지에 PM 대리 제출 안내가 추가됩니다.');
      renderFallbackEditor(agents, owner);
      renderProxyAgentsEditor(agents, owner);
    }
  }

  function renderDetail() {
    if (!state.selectedTaskId || state.backendUnsupported) {
      detailOverlay.hidden = true;
      root.classList.remove('has-task-detail');
      return;
    }
    // Preserve focus if typing an approval note or control note inside the detail drawer
    if (
      detailOverlay.contains(document.activeElement)
      && (document.activeElement?.classList?.contains('tb-approval-note') || document.activeElement?.classList?.contains('tb-detail-note'))
    ) {
      return;
    }
    detailOverlay.hidden = false;
    root.classList.add('has-task-detail');
    detailOverlay.replaceChildren();

    const topBar = el('header', 'tb-detail-top');
    const back = button('← 닫기', 'secondary tb-btn-compact', closeTaskDetail);
    const titleWrap = el('div', 'tb-detail-title-wrap');
    const cachedTask = state.taskDetail?.task ?? state.tasks.find(t => t.id === state.selectedTaskId);
    const heading = el('h2', '', cachedTask?.title || state.selectedTaskId);
    heading.dataset.userContent = '';
    titleWrap.append(heading);
    if (cachedTask) {
      const st = statusMeta(cachedTask.status);
      const sub = el('div', 'tb-detail-badges');
      sub.append(el('span', `tb-pill tb-tone-${st.tone}`, st.label), el('code', 'tb-id', cachedTask.id));
      if (cachedTask.version !== undefined) sub.append(el('span', 'tb-chip', `v${cachedTask.version}`));
      const detailBadges = deriveTaskBadges(cachedTask, eventsForTask(cachedTask), principalName);
      for (const badge of detailBadges) {
        const label = badge.kind === 'proxy' ? t(badge.labelKey, badge.proxyName) : t(badge.labelKey);
        const pill = el('span', `tb-pill tb-tone-${badge.tone}`, label);
        pill.dataset.badge = badge.kind;
        sub.append(pill);
      }
      titleWrap.append(sub);
    }
    topBar.append(back, titleWrap);
    detailOverlay.append(topBar);

    if (state.taskDetailLoading && !cachedTask) {
      detailOverlay.append(el('p', 'tb-empty', '작업 상세 정보를 불러오는 중…'));
      return;
    }
    if (state.taskDetailError) {
      const errCard = el('section', 'tb-banner tb-banner-error');
      errCard.setAttribute('role', 'alert');
      errCard.append(
        el('p', '', state.taskDetailError),
        button(t('Retry'), 'secondary tb-retry-btn', () => void loadTaskDetail(state.selectedTaskId))
      );
      detailOverlay.append(errCard);
      return;
    }
    if (!cachedTask) return;

    const body = el('div', 'tb-detail-body');
    const task = cachedTask;
    const goal = task.goal_id ? state.goals.find(g => g.id === task.goal_id) : null;

    // Action buttons (owner / PM reassign & reviewer change)
    const perms = taskActionsFor(task, getMe(), goal, { v2: state.v2Supported, pmId: state.settings.pm_id });
    if (perms.canPause || perms.canResume || perms.canCancel || perms.canReassign || perms.canChangeReviewer) {
      const actionCard = el('section', 'tb-detail-section tb-detail-actions');
      const row = el('div', 'tb-btn-row');
      if (perms.canPause) {
        const b = button('일시정지', 'secondary tb-btn-compact', () => void mutateTask(task, 'pause'));
        row.append(b);
      }
      if (perms.canResume) {
        const b = button('재개', 'primary tb-btn-compact', () => void mutateTask(task, 'resume'));
        row.append(b);
      }
      if (perms.canCancel) {
        const b = button('작업 취소', 'secondary tb-btn-compact tb-danger', () => {
          if (confirm('이 작업을 취소할까요?')) void mutateTask(task, 'cancel');
        });
        row.append(b);
      }
      if (row.childNodes.length) actionCard.append(row);

      const agents = knownAgents();
      const formatAgentOption = agent => {
        if (!state.v2Supported) return agent.name;
        const avail = availabilityById(agent.id);
        if (avail && avail.effective_state !== 'available') {
          return `${agent.name} (${t(availabilityStateMeta(avail.effective_state).label)})`;
        }
        return agent.name;
      };

      if (perms.canReassign) {
        const group = el('div', 'tb-control-group');
        group.dataset.section = 'reassign-control';
        group.append(el('span', 'tb-control-label', t('담당자 변경')));

        const reassignRow = el('div', 'tb-reassign-row');
        const select = el('select', 'tb-select-compact');
        select.dataset.control = 'reassign-assignee';
        select.setAttribute('aria-label', t('새 담당자 선택'));
        for (const agent of agents) {
          select.append(new Option(formatAgentOption(agent), agent.id));
        }
        if (task.assignee_id && agents.some(a => a.id === task.assignee_id)) {
          select.value = task.assignee_id;
        }
        reassignRow.append(select);

        let reviewerSelect = null;
        let noteInput = null;
        const errLine = el('p', 'error');
        errLine.setAttribute('role', 'alert');

        if (state.v2Supported) {
          reviewerSelect = el('select', 'tb-select-compact');
          reviewerSelect.dataset.control = 'reassign-reviewer';
          reviewerSelect.setAttribute('aria-label', t('검토자 함께 변경 (선택)'));
          reviewerSelect.append(new Option(t('검토자 유지'), '__keep__'));
          reviewerSelect.append(new Option(t('검토자 없음'), ''));
          for (const agent of agents) {
            reviewerSelect.append(new Option(formatAgentOption(agent), agent.id));
          }
          reviewerSelect.value = '__keep__';
          reassignRow.append(reviewerSelect);

          noteInput = el('input', 'tb-detail-note');
          noteInput.type = 'text';
          noteInput.maxLength = 4000;
          noteInput.dataset.control = 'reassign-note';
          noteInput.placeholder = t('인계 메모 (선택)');
          noteInput.setAttribute('aria-label', t('인계 메모 (선택)'));
        }

        const reassignBtn = button(t('담당자 변경'), 'secondary tb-btn-compact', async () => {
          if (!select.value) return;
          errLine.textContent = '';
          const payload = { assignee_id: select.value };
          if (state.v2Supported) {
            let effectiveReviewer = task.reviewer_id ?? null;
            if (reviewerSelect && reviewerSelect.value !== '__keep__') {
              payload.reviewer_id = reviewerSelect.value || null;
              effectiveReviewer = payload.reviewer_id;
            }
            if (effectiveReviewer && effectiveReviewer === payload.assignee_id) {
              errLine.textContent = t('검토자는 담당자와 달라야 합니다.');
              return;
            }
            const noteText = noteInput?.value?.trim() ?? '';
            if (noteText) payload.note = noteText;
          }
          reassignBtn.disabled = true;
          try { await mutateTask(task, 'reassign', payload); }
          finally { reassignBtn.disabled = false; }
        });
        reassignBtn.dataset.action = 'reassign';
        reassignBtn.disabled = agents.length === 0;
        reassignRow.append(reassignBtn);
        group.append(reassignRow);
        if (noteInput) group.append(noteInput);
        group.append(errLine);
        actionCard.append(group);
      }

      if (perms.canChangeReviewer) {
        const group = el('div', 'tb-control-group');
        group.dataset.section = 'reviewer-control';
        group.dataset.v2Section = 'reviewer-control';
        group.append(el('span', 'tb-control-label', t('검토자 변경')));

        const reviewerRow = el('div', 'tb-reassign-row');
        const reviewerSelect = el('select', 'tb-select-compact');
        reviewerSelect.dataset.control = 'reviewer-select';
        reviewerSelect.setAttribute('aria-label', t('새 검토자 선택'));
        reviewerSelect.append(new Option(t('검토자 없음'), ''));
        const seenReviewers = new Set();
        for (const agent of agents) {
          if (agent.id === task.assignee_id) continue;
          seenReviewers.add(agent.id);
          reviewerSelect.append(new Option(formatAgentOption(agent), agent.id));
        }
        for (const p of getPrincipals()) {
          if (p && p.kind === 'owner' && p.active !== false && p.id !== task.assignee_id && !seenReviewers.has(p.id)) {
            seenReviewers.add(p.id);
            reviewerSelect.append(new Option(p.name || p.id, p.id));
          }
        }
        if (task.reviewer_id && !seenReviewers.has(task.reviewer_id) && task.reviewer_id !== task.assignee_id) {
          reviewerSelect.append(new Option(principalName(task.reviewer_id), task.reviewer_id));
        }
        reviewerSelect.value = task.reviewer_id && task.reviewer_id !== task.assignee_id ? task.reviewer_id : '';

        const noteInput = el('input', 'tb-detail-note');
        noteInput.type = 'text';
        noteInput.maxLength = 4000;
        noteInput.dataset.control = 'reviewer-note';
        noteInput.placeholder = t('검토자 변경 메모 (선택)');
        noteInput.setAttribute('aria-label', t('검토자 변경 메모 (선택)'));

        const errLine = el('p', 'error');
        errLine.setAttribute('role', 'alert');

        const reviewerBtn = button(t('검토자 변경'), 'secondary tb-btn-compact', async () => {
          errLine.textContent = '';
          const nextReviewerId = reviewerSelect.value || null;
          if (nextReviewerId && nextReviewerId === task.assignee_id) {
            errLine.textContent = t('검토자는 담당자와 달라야 합니다.');
            return;
          }
          const payload = { reviewer_id: nextReviewerId };
          const noteText = noteInput.value.trim();
          if (noteText) payload.note = noteText;
          reviewerBtn.disabled = true;
          try { await mutateTask(task, 'reviewer', payload); }
          finally { reviewerBtn.disabled = false; }
        });
        reviewerBtn.dataset.action = 'change-reviewer';

        reviewerRow.append(reviewerSelect, reviewerBtn);
        group.append(reviewerRow, noteInput, errLine);
        actionCard.append(group);
      }

      body.append(actionCard);
    }

    // Metadata
    const metaList = el('dl', 'tb-meta-grid');
    const addMeta = (label, nodeOrText) => {
      const item = el('div');
      item.append(el('dt', '', label));
      const dd = el('dd');
      if (typeof nodeOrText === 'string') { dd.textContent = nodeOrText; dd.dataset.userContent = ''; }
      else dd.append(nodeOrText);
      item.append(dd);
      metaList.append(item);
    };
    addMeta('담당자', principalName(task.assignee_id));
    if (task.reviewer_id) addMeta('검토자', principalName(task.reviewer_id));
    if (task.creator_id) addMeta('생성자', principalName(task.creator_id));
    if (task.role) addMeta('역할', task.role);
    if (task.workspace) addMeta('작업 경로', el('code', 'tb-code-wrap', task.workspace));
    if (task.goal_id) {
      const gBtn = button(goal?.text ? `${goal.text.slice(0, 48)}${goal.text.length > 48 ? '…' : ''}` : task.goal_id, 'text-button tb-inline-link', () => openGoal(task.goal_id));
      gBtn.dataset.userContent = '';
      addMeta('목표', gBtn);
    }
    const deps = parseJsonArray(task.depends_on);
    if (deps.length > 0) {
      const depWrap = el('div', 'tb-dep-links');
      for (const depId of deps) {
        depWrap.append(button(String(depId), 'secondary tb-btn-xs', () => openTask(String(depId))));
      }
      addMeta('선행 작업', depWrap);
    }
    addMeta('시도 횟수', String(task.attempt ?? 1));
    addMeta('생성 시각', formatTime(task.created_at));
    if (task.started_at) addMeta('시작 시각', formatTime(task.started_at));
    if (task.finished_at) addMeta('완료 시각', formatTime(task.finished_at));
    body.append(metaList);

    if (task.description) {
      const sec = el('section', 'tb-detail-section');
      sec.append(el('h3', '', '설명'));
      const p = el('p', 'tb-prewrap', task.description);
      p.dataset.userContent = '';
      sec.append(p);
      body.append(sec);
    }

    if (task.last_report) {
      const sec = el('section', 'tb-detail-section');
      sec.append(el('h3', '', '최근 진행 보고'));
      const p = el('p', 'tb-prewrap', task.last_report);
      p.dataset.userContent = '';
      sec.append(p);
      body.append(sec);
    }

    if (task.result_summary) {
      const sec = el('section', 'tb-detail-section');
      sec.append(el('h3', '', '결과 요약'));
      const p = el('p', 'tb-prewrap', task.result_summary);
      p.dataset.userContent = '';
      sec.append(p);
      body.append(sec);
    }

    const resultUrls = parseJsonArray(task.result_urls);
    if (resultUrls.length > 0) {
      const sec = el('section', 'tb-detail-section');
      sec.append(el('h3', '', '결과물 / URL'));
      const ul = el('ul', 'tb-url-list');
      for (const entry of resultUrls) {
        const li = el('li');
        const raw = typeof entry === 'string' ? entry : (entry?.url ?? JSON.stringify(entry));
        const label = typeof entry === 'object' && entry?.name ? entry.name : raw;
        const safeHref = safeExternalUrl(raw);
        if (safeHref) {
          const a = el('a', 'tb-result-link', label);
          a.href = safeHref;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          li.append(a);
        } else {
          const code = el('code', 'tb-code-wrap', String(raw));
          code.dataset.userContent = '';
          li.append(code);
        }
        ul.append(li);
      }
      sec.append(ul);
      body.append(sec);
    }

    // Approvals for this task
    const taskApprovals = state.taskDetail?.approvals ?? [];
    if (taskApprovals.length > 0) {
      const sec = el('section', 'tb-detail-section');
      sec.append(el('h3', '', `승인 내역 (${taskApprovals.length})`));
      const list = el('div', 'tb-stack');
      for (const apr of taskApprovals) {
        list.append(renderApprovalCard(apr, { showTaskLink: false }));
      }
      sec.append(list);
      body.append(sec);
    }

    // Event timeline
    const eventsSec = el('section', 'tb-detail-section');
    const events = state.taskDetail?.events ?? [];
    eventsSec.append(el('h3', '', `이벤트 타임라인 (${events.length})`));
    if (state.taskDetailLoading && events.length === 0) {
      eventsSec.append(el('p', 'fine', '타임라인을 불러오는 중…'));
    } else if (events.length === 0) {
      eventsSec.append(el('p', 'fine', '기록된 이벤트가 없습니다.'));
    } else {
      const timeline = el('ol', 'tb-timeline');
      for (const ev of events) {
        const li = el('li', 'tb-timeline-item');
        const evData = parseEventData(ev.data);
        const top = el('div', 'tb-timeline-top');
        top.append(
          el('span', 'tb-chip', t(eventKindLabel(ev.kind))),
          el('strong', '', principalName(ev.actor_id)),
          el('time', 'fine', formatTime(ev.created_at))
        );
        if (ev.kind === 'reassigned' && evData.auto === true) {
          top.append(el('span', 'tb-pill tb-tone-indigo', t('자동 인계')));
        }
        if (ev.kind === 'submitted' && typeof evData.proxy_by === 'string' && evData.proxy_by.trim()) {
          top.append(el('span', 'tb-pill tb-tone-purple', t('대리 제출 (by {0})', principalName(evData.proxy_by))));
        }
        if (ev.kind === 'stalled') {
          if (evData.reason === 'no_fallback') {
            top.append(el('span', 'tb-pill tb-tone-red', t('대체 담당 없음')));
          } else if (evData.wait_until) {
            top.append(el('span', 'tb-pill tb-tone-amber', t('복귀 대기: {0}', formatTime(evData.wait_until))));
          }
        }
        li.append(top);
        if (ev.body) {
          const b = el('p', 'tb-prewrap', ev.body);
          b.dataset.userContent = '';
          li.append(b);
        }
        timeline.append(li);
      }
      eventsSec.append(timeline);
    }
    body.append(eventsSec);

    detailOverlay.append(body);
  }

  function renderErrorState(message) {
    if (root.childElementCount === 0) {
      root.append(backBtn, header, unsupportedCard, errorBanner, composerCard, alertStrip, tabsBar, workspaceBody, detailOverlay);
    }
    errorTitle.textContent = t('Could not load Tasks.');
    errorDesc.textContent = message || t('Could not load task board data.');
    errorRetry.textContent = t('Retry');
    errorRetry.disabled = state.loading;
    errorBanner.hidden = false;
  }

  function renderAll() {
    try {
      if (root.childElementCount === 0) {
        root.append(backBtn, header, unsupportedCard, errorBanner, composerCard, alertStrip, tabsBar, workspaceBody, detailOverlay);
      }
      unsupportedTitle.textContent = t('Backend update required');
      unsupportedDesc.textContent = t('This server does not have the Tasks API (/api/v1/goals) deployed yet. Update the backend and try again.');
      unsupportedRetry.textContent = t('Retry');
      unsupportedCard.hidden = !state.backendUnsupported;

      errorTitle.textContent = t('Could not load Tasks.');
      errorDesc.textContent = state.syncError;
      errorRetry.textContent = t('Retry');
      errorRetry.disabled = state.loading;
      errorBanner.hidden = state.backendUnsupported || !state.syncError;

      renderHeader();
      renderComposer();
      renderAlertStrip();
      renderTabs();
      renderPanelsVisibility();
      renderDetail();
      if (!state.backendUnsupported) {
        if (state.activeTab === 'board') renderBoard();
        else if (state.activeTab === 'approvals') renderApprovals();
        else if (state.activeTab === 'unread') renderUnread();
        else if (state.activeTab === 'schedules') renderSchedules();
        else if (state.activeTab === 'settings') renderSettings();
      }
    } catch (error) {
      state.syncError = error?.message || t('Could not render Tasks.');
      renderErrorState(state.syncError);
    }
  }

  // --- Lifecycle API ---
  function start() {
    state.viewActive = true;
    // Allow recovering automatically if the backend was updated after an earlier 404 probe.
    state.backendUnsupported = false;
    renderAll();
    void refreshAll();
  }

  function stop() {
    state.viewActive = false;
    clearPoll();
    if (/^#(task|goal)=/.test(location.hash)) updateHash('');
  }

  function reset() {
    state.generation++;
    state.viewActive = false;
    state.backendUnsupported = false;
    state.v2Supported = false;
    state.loading = false;
    state.syncError = '';
    state.lastSyncedAt = 0;
    state.activeTab = 'board';
    state.goalFilter = 'all';
    state.assigneeFilter = '';
    state.selectedGoalId = null;
    state.selectedGoalDetail = null;
    state.selectedTaskId = null;
    state.taskDetail = null;
    state.taskDetailError = '';
    state.goals = [];
    state.tasks = [];
    state.approvals = [];
    state.unreadEvents = [];
    state.schedules = [];
    state.availability = [];
    state.settings = normalizeSettings(null);
    state.draftFallbacks = {};
    state.draftProxyAgents = [];
    state.settingsDirty = false;
    state.settingsLoaded = false;
    state.editingScheduleId = null;
    state.goalComposeSignature = '';
    state.goalComposeKey = '';
    approvalNotes.clear();
    taskEventsByTaskId.clear();
    clearPoll();
    clearTimeout(realtimeDebounce);
    updateNavBadges();
  }

  return {
    start,
    stop,
    reset,
    refresh: refreshAll,
    refreshBadge: refreshUnreadOnly,
    onRealtimeEvent,
    setRealtimeState,
    availabilityChanged,
    openTask,
    openGoal,
    render: renderAll
  };
}
