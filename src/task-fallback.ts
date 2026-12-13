import type { AvailabilityState, Goal, GoalDigest, GoalDigestTask, Task, TaskEvent, TaskStatus } from './types';

export interface AvailabilityEntry {
  principal_id: string;
  state: AvailabilityState;
  until: string | null;
  reason: string | null;
  set_by: string | null;
  updated_at: string | null;
}

export interface AssigneeMove {
  task: Task;
  from: string;
  to: string;
  handoff: boolean;
  nextStatus: 'waiting' | 'assigned';
  nextAttempt: number;
  reason: string;
  state: AvailabilityState;
  period: string;
}

export interface ReviewerMove {
  task: Task;
  from: string;
  to: string;
  notifyReview: boolean;
  reason: string;
  state: AvailabilityState;
  period: string;
}

export interface StallAction {
  task: Task;
  principalId: string;
  state: AvailabilityState;
  reason: string;
  period: string;
  stallType: 'wait_until' | 'no_fallback';
  role: 'assignee' | 'reviewer';
  waitUntil: string | null;
}

export interface FallbackPassInput {
  nowMs: number;
  handoffMinutes: number;
  fallbacks: Record<string, string[]>;
  availability: Map<string, AvailabilityEntry>;
  activeAgentIds: Set<string>;
  tasks: Task[];
  allTaskStatuses?: Map<string, TaskStatus>;
  lastSubmitters: Map<string, string[]>;
  existingStalledKeys: Set<string>;
  targetAgentIds?: Set<string>;
}

export interface FallbackPassPlan {
  assigneeMoves: AssigneeMove[];
  reviewerMoves: ReviewerMove[];
  stalls: StallAction[];
}

const TERMINAL = new Set<TaskStatus>(['done', 'failed', 'cancelled']);
const REVIEWER_ACTIVE = new Set<TaskStatus>(['waiting', 'assigned', 'in_progress', 'in_review']);

export function effectiveAvailabilityState(
  record: Pick<AvailabilityEntry, 'state' | 'until'> | null | undefined,
  nowMs: number
): AvailabilityState {
  if (!record || record.state === 'available') return 'available';
  if (record.state === 'offline') return 'offline';
  if (record.until !== null) {
    const untilMs = Date.parse(record.until);
    if (Number.isFinite(untilMs) && untilMs <= nowMs) return 'available';
  }
  return 'limited';
}

export function stallKey(
  taskId: string,
  principalId: string,
  period: string,
  stallType: 'wait_until' | 'no_fallback',
  role: 'assignee' | 'reviewer'
): string {
  return `${taskId}|${principalId}|${period}|${stallType}|${role}`;
}

export function pickFallbackCandidate(
  agentId: string,
  opts: {
    fallbacks: Record<string, string[]>;
    availability: Map<string, AvailabilityEntry>;
    activeAgentIds: Set<string>;
    nowMs: number;
    exclude: (string | null | undefined)[];
  }
): string | null {
  const list = opts.fallbacks[agentId] ?? [];
  const excluded = new Set<string>([agentId]);
  for (const id of opts.exclude) if (id) excluded.add(id);
  for (const candidate of list) {
    if (!opts.activeAgentIds.has(candidate) || excluded.has(candidate)) continue;
    if (effectiveAvailabilityState(opts.availability.get(candidate), opts.nowMs) === 'available') return candidate;
  }
  return null;
}

export function planFallbackPass(input: FallbackPassInput): FallbackPassPlan {
  const { nowMs, handoffMinutes, fallbacks, availability, activeAgentIds, tasks, lastSubmitters, existingStalledKeys, targetAgentIds } = input;
  const statuses = input.allTaskStatuses ?? new Map(tasks.map(t => [t.id, t.status]));
  const handoffThresholdMs = nowMs + handoffMinutes * 60_000;
  const assigneeMoves: AssigneeMove[] = [];
  const reviewerMoves: ReviewerMove[] = [];
  const stalls: StallAction[] = [];
  const emittedStalls = new Set(existingStalledKeys);

  const unavailableState = (agentId: string): { entry: AvailabilityEntry; state: AvailabilityState } | null => {
    if (targetAgentIds && !targetAgentIds.has(agentId)) return null;
    const entry = availability.get(agentId);
    if (!entry) return null;
    const state = effectiveAvailabilityState(entry, nowMs);
    if (state === 'available') return null;
    return { entry, state };
  };

  for (const task of tasks) {
    // Q5: Single workroom tasks never auto-reassign on offline or limited; legacy goal tasks retain fallback policy.
    if (TERMINAL.has(task.status) || task.status === 'paused' || task.status === 'awaiting_approval' || task.room_id) continue;

    let effectiveAssignee = task.assignee_id;
    let effectiveReviewer = task.reviewer_id;

    // 1. Check assignee unavailability (waiting, assigned, in_progress)
    if (task.status === 'waiting' || task.status === 'assigned' || task.status === 'in_progress') {
      const unavail = unavailableState(task.assignee_id);
      if (unavail) {
        const { entry, state } = unavail;
        const period = entry.updated_at ?? '';
        const reason = entry.reason?.trim() || state;
        const isInProgress = task.status === 'in_progress';
        const untilMs = entry.until !== null ? Date.parse(entry.until) : NaN;
        const shouldWait = isInProgress && entry.until !== null && Number.isFinite(untilMs) && untilMs <= handoffThresholdMs;

        if (shouldWait) {
          const key = stallKey(task.id, task.assignee_id, period, 'wait_until', 'assignee');
          if (!emittedStalls.has(key)) {
            emittedStalls.add(key);
            stalls.push({
              task,
              principalId: task.assignee_id,
              state,
              reason,
              period,
              stallType: 'wait_until',
              role: 'assignee',
              waitUntil: entry.until
            });
          }
        } else {
          const candidate = pickFallbackCandidate(task.assignee_id, {
            fallbacks,
            availability,
            activeAgentIds,
            nowMs,
            exclude: [effectiveReviewer]
          });
          if (candidate) {
            const depsIncomplete = task.depends_on.some(depId => statuses.get(depId) !== 'done');
            const nextStatus: 'waiting' | 'assigned' = isInProgress ? 'assigned' : (depsIncomplete ? 'waiting' : 'assigned');
            assigneeMoves.push({
              task,
              from: task.assignee_id,
              to: candidate,
              handoff: isInProgress,
              nextStatus,
              nextAttempt: isInProgress ? task.attempt + 1 : task.attempt,
              reason,
              state,
              period
            });
            effectiveAssignee = candidate;
          } else {
            const key = stallKey(task.id, task.assignee_id, period, 'no_fallback', 'assignee');
            if (!emittedStalls.has(key)) {
              emittedStalls.add(key);
              stalls.push({
                task,
                principalId: task.assignee_id,
                state,
                reason,
                period,
                stallType: 'no_fallback',
                role: 'assignee',
                waitUntil: entry.until
              });
            }
          }
        }
      }
    }

    // 2. Check reviewer unavailability (waiting, assigned, in_progress, in_review)
    if (effectiveReviewer && REVIEWER_ACTIVE.has(task.status)) {
      const unavail = unavailableState(effectiveReviewer);
      if (unavail) {
        const { entry, state } = unavail;
        const period = entry.updated_at ?? '';
        const reason = entry.reason?.trim() || state;
        const submitters = lastSubmitters.get(task.id) ?? [];
        const candidate = pickFallbackCandidate(effectiveReviewer, {
          fallbacks,
          availability,
          activeAgentIds,
          nowMs,
          exclude: [effectiveAssignee, ...submitters]
        });
        if (candidate) {
          reviewerMoves.push({
            task,
            from: effectiveReviewer,
            to: candidate,
            notifyReview: task.status === 'in_review',
            reason,
            state,
            period
          });
          effectiveReviewer = candidate;
        } else if (task.status === 'in_review') {
          const key = stallKey(task.id, effectiveReviewer, period, 'no_fallback', 'reviewer');
          if (!emittedStalls.has(key)) {
            emittedStalls.add(key);
            stalls.push({
              task,
              principalId: effectiveReviewer,
              state,
              reason,
              period,
              stallType: 'no_fallback',
              role: 'reviewer',
              waitUntil: entry.until
            });
          }
        }
      }
    }
  }

  return { assigneeMoves, reviewerMoves, stalls };
}

export function computeDigestNext(
  task: Task,
  opts: {
    assigneeName: string;
    reviewerName: string | null;
    lastEvent: TaskEvent | null;
    taskStatusById: Map<string, TaskStatus>;
  }
): string {
  if (task.status === 'done') return 'done';
  if (task.status === 'cancelled') return 'cancelled';
  if (task.status === 'paused') return 'owner must resume';
  if (task.status === 'failed') return 'PM must reassign or replan';
  if (opts.lastEvent?.kind === 'stalled') return 'owner/PM must decide';
  switch (task.status) {
    case 'assigned':
      return `${opts.assigneeName} must start`;
    case 'in_progress':
      return `${opts.assigneeName} must submit`;
    case 'in_review':
      return `${opts.reviewerName ?? 'owner/PM'} must review`;
    case 'awaiting_approval':
      return 'owner must approve';
    case 'waiting': {
      const pendingDeps = task.depends_on.filter(depId => opts.taskStatusById.get(depId) !== 'done');
      return pendingDeps.length ? `waiting on ${pendingDeps.join(', ')}` : 'waiting on dependencies';
    }
    default:
      return 'owner/PM must decide';
  }
}

export function buildGoalDigest(input: {
  goal: Goal;
  generatedAt: string;
  tasks: Task[];
  lastEventsByTask: Map<string, TaskEvent>;
  principalNames: Map<string, string>;
  unavailable: { id: string; name: string; state: AvailabilityState; until: string | null }[];
  pendingApprovals: number;
}): GoalDigest {
  const { goal, generatedAt, tasks, lastEventsByTask, principalNames, unavailable, pendingApprovals } = input;
  const nameOf = (principalId: string) => principalNames.get(principalId) ?? principalId;
  const taskStatusById = new Map(tasks.map(t => [t.id, t.status]));

  const digestTasks: GoalDigestTask[] = tasks.map(task => {
    const assigneeName = nameOf(task.assignee_id);
    const reviewerName = task.reviewer_id ? nameOf(task.reviewer_id) : null;
    const lastEvent = lastEventsByTask.get(task.id) ?? null;
    return {
      id: task.id,
      seq: task.seq,
      title: task.title,
      status: task.status,
      assignee: assigneeName,
      reviewer: reviewerName,
      attempt: task.attempt,
      last_event: lastEvent
        ? { kind: lastEvent.kind, actor: nameOf(lastEvent.actor_id), at: lastEvent.created_at }
        : null,
      next: computeDigestNext(task, { assigneeName, reviewerName, lastEvent, taskStatusById })
    };
  });

  return {
    goal: {
      id: goal.id,
      status: goal.status,
      text: goal.text.length > 200 ? goal.text.slice(0, 200) : goal.text
    },
    generated_at: generatedAt,
    tasks: digestTasks,
    unavailable,
    pending_approvals: pendingApprovals
  };
}
