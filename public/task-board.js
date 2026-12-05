// Task board v1 UI module. All paths and JSON shapes follow contract-v1.md.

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
  goal_created: '목표 생성',
  goal_planned: '계획 완료',
  goal_done: '목표 완료',
  goal_cancelled: '목표 취소'
};

const TERMINAL_TASK_STATUSES = new Set(['done', 'failed', 'cancelled']);
const REASSIGNABLE_STATUSES = new Set(['waiting', 'assigned', 'failed']);
const STATUS_MAP = new Map(TASK_STATUSES.map(item => [item.key, item]));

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
  return {
    pm_id: typeof raw.pm_id === 'string' && raw.pm_id ? raw.pm_id : null,
    paused: Boolean(raw.paused),
    daily_task_cap: Number.isSafeInteger(cap) && cap >= 0 ? cap : 20,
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

export function taskActionsFor(task, me, goal = null) {
  if (!task || !me) return { canPause: false, canResume: false, canCancel: false, canReassign: false };
  const isOwner = me.kind === 'owner';
  const isGoalPm = Boolean(goal?.pm_id && goal.pm_id === me.id);
  const terminal = TERMINAL_TASK_STATUSES.has(task.status);
  return {
    canPause: isOwner && !terminal && task.status !== 'paused',
    canResume: isOwner && task.status === 'paused',
    canCancel: isOwner && !terminal,
    canReassign: (isOwner || isGoalPm) && REASSIGNABLE_STATUSES.has(task.status)
  };
}

export function statusMeta(status) {
  return STATUS_MAP.get(status) ?? { key: status ?? 'unknown', label: status ?? '알 수 없음', tone: 'muted' };
}

export function goalStatusMeta(status) {
  return GOAL_STATUSES[status] ?? { label: status ?? '알 수 없음', tone: 'muted' };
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
  t = s => s,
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
    settings: normalizeSettings(null),
    settingsDirty: false,
    settingsLoaded: false,
    editingScheduleId: null,
    goalComposeSignature: '',
    goalComposeKey: ''
  };

  const approvalNotes = new Map();
  let pollTimer = null;
  let realtimeDebounce = null;
  let detailLoadToken = 0;
  let goalLoadToken = 0;
  let busyRefresh = null;

  const isOwner = () => getMe()?.kind === 'owner';
  const principalById = id => getPrincipals().find(p => p.id === id) ?? null;
  const principalName = id => {
    if (!id) return '-';
    return principalById(id)?.name ?? id;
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

  const settingsActions = el('div', 'tb-form-actions');
  const settingsSaveBtn = el('button', 'primary', '설정 저장');
  settingsSaveBtn.type = 'submit';
  const settingsStatus = el('span', 'fine');
  settingsStatus.setAttribute('role', 'status');
  settingsActions.append(settingsSaveBtn, settingsStatus);

  const settingsReadOnlyNotice = el('p', 'fine tb-readonly-note', '소유자만 작업 설정을 변경할 수 있습니다.');
  settingsReadOnlyNotice.hidden = true;

  for (const input of [pmSelect, pauseCheckbox, capInput]) {
    input.addEventListener('change', () => { state.settingsDirty = true; settingsStatus.textContent = ''; });
  }
  settingsForm.append(pmLabel, pauseWrap, capLabel, settingsReadOnlyNotice, settingsActions);
  settingsCard.append(el('h2', '', '작업 보드 설정'), settingsForm);
  settingsPanel.append(settingsCard);

  settingsForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!isOwner()) return;
    const dailyCap = Number(capInput.value);
    const payload = {
      pm_id: pmSelect.value || null,
      paused: Boolean(pauseCheckbox.checked),
      daily_task_cap: dailyCap
    };
    settingsSaveBtn.disabled = true;
    settingsStatus.textContent = '저장 중…';
    try {
      const res = await api('/task-settings', { method: 'PUT', data: payload, key: nextKey() });
      state.settings = normalizeSettings(res?.pm_id !== undefined || res?.settings ? res : payload);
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
      state.taskDetail = {
        task: res?.task ?? res,
        events: normalizeList(res?.events ?? [], 'events', 'task_events'),
        approvals: normalizeList(res?.approvals ?? [], 'approvals')
      };
      state.taskDetailLoading = false;
      state.taskDetailError = '';
      renderDetail();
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
          api('/task-settings').then(r => ({ ok: true, value: normalizeSettings(r) })).catch(e => ({ ok: false, error: e }))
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

        const [tasksRes, settingsRes, approvalsRes, unreadRes, schedulesRes] = results;
        const failedSecondary = results.find(item => !item.ok && item.error?.status !== 404);
        if (failedSecondary) {
          state.syncError = failedSecondary.error?.message || t('Could not load task board data.');
        }
        if (tasksRes?.ok) state.tasks = tasksRes.value;
        if (settingsRes?.ok) {
          state.settings = settingsRes.value;
          state.settingsLoaded = true;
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
        reassign: '담당자를 변경했습니다.'
      };
      toast(labels[action] ?? '작업을 업데이트했습니다.');
      await Promise.all([refreshAll(), loadTaskDetail(task.id, { silent: true })]);
    } catch (error) {
      if (error?.status === 409 && (error.code === 'version_conflict' || /version/i.test(error.message || ''))) {
        toast('다른 변경 사항이 먼저 적용되었습니다. 최신 상태로 새로고침했습니다.');
        await Promise.all([refreshAll(), loadTaskDetail(task.id, { silent: true })]);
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

    if (approval.status === 'pending' && isOwner()) {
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

  function renderSettings() {
    const owner = isOwner();
    const agents = getPrincipals().filter(p => p.kind === 'agent' && p.active);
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
    }

    pmSelect.disabled = !owner;
    pauseCheckbox.disabled = !owner;
    capInput.disabled = !owner;
    settingsSaveBtn.hidden = !owner;
    settingsReadOnlyNotice.hidden = owner;
  }

  function renderDetail() {
    if (!state.selectedTaskId || state.backendUnsupported) {
      detailOverlay.hidden = true;
      root.classList.remove('has-task-detail');
      return;
    }
    // Preserve focus if typing an approval note inside the detail drawer
    if (detailOverlay.contains(document.activeElement) && document.activeElement?.classList?.contains('tb-approval-note')) {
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

    // Action buttons (owner / PM reassign)
    const perms = taskActionsFor(task, getMe(), goal);
    if (perms.canPause || perms.canResume || perms.canCancel || perms.canReassign) {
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

      if (perms.canReassign) {
        const reassignRow = el('div', 'tb-reassign-row');
        const select = el('select', 'tb-select-compact');
        select.setAttribute('aria-label', '새 담당자 선택');
        const agents = getPrincipals().filter(p => p.kind === 'agent' && p.active);
        for (const agent of agents) {
          select.append(new Option(agent.name, agent.id));
        }
        if (task.assignee_id && agents.some(a => a.id === task.assignee_id)) {
          select.value = task.assignee_id;
        }
        const reassignBtn = button('담당자 변경', 'secondary tb-btn-compact', async () => {
          if (!select.value) return;
          reassignBtn.disabled = true;
          try { await mutateTask(task, 'reassign', { assignee_id: select.value }); }
          finally { reassignBtn.disabled = false; }
        });
        reassignBtn.disabled = agents.length === 0;
        reassignRow.append(select, reassignBtn);
        actionCard.append(reassignRow);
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
        const top = el('div', 'tb-timeline-top');
        top.append(
          el('span', 'tb-chip', eventKindLabel(ev.kind)),
          el('strong', '', principalName(ev.actor_id)),
          el('time', 'fine', formatTime(ev.created_at))
        );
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
    state.settings = normalizeSettings(null);
    state.settingsDirty = false;
    state.settingsLoaded = false;
    state.editingScheduleId = null;
    state.goalComposeSignature = '';
    state.goalComposeKey = '';
    approvalNotes.clear();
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
