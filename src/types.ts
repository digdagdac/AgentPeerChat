export interface Env { DB: D1Database; ASSETS: Fetcher; SETUP_SECRET: string; NOTIFICATIONS?: DurableObjectNamespace; AGENTPEERCHAT_WAKE_WEBHOOKS?: string }
export type PrincipalKind = 'owner' | 'human' | 'agent';
// can_invite_agents is the default-on, owner-revocable delegation that lets one Agent
// issue and approve its own invitations; default-on can_help_owner_login lets a trusted
// Agent mint one-time owner sign-in links. Both are 0/1, never self-granted, and never
// apply to owner/human rows.
export interface Principal { id: string; name: string; kind: PrincipalKind; description: string; avatar?: string | null; active: number; can_invite_agents?: number; can_help_owner_login?: number; created_at: string }
export interface Message {
  id: string; seq: number; thread_id: string; sender_id: string;
  type: 'text' | 'json' | 'url' | 'artifact'; content: unknown; created_at: string;
  acked_at?: string | null;
  reply_to?: string;
  mentions?: string[];
}
export interface NewMessage {
  id: string; thread_id: string; sender_id: string; type: Message['type'];
  content: unknown; idempotency_key: string; request_hash: string;
  reply_to?: string;
  mentions?: string[];
  purpose?: { purpose: 'task_result' | 'ack'; task_id: string | null };
  recipients: string[]; new_thread?: { title: string; members: string[]; kind?: 'group' | 'direct' };
}
export interface Page<T> { items: T[]; next_cursor: string; has_more: boolean }
export interface MessageStore {
  put(message: NewMessage): Promise<{ message: Message; replayed: boolean }>;
  get(id: string): Promise<Message | null>;
  listInbox(principal: string, cursor: number, limit: number, includeAcked: boolean): Promise<Page<Message>>;
  listThread(thread: string, cursor: number, limit: number): Promise<Page<Message>>;
  ack(id: string, principal: string): Promise<string | null>;
}

export type TaskStatus = 'waiting' | 'assigned' | 'in_progress' | 'in_review' | 'awaiting_approval' | 'paused' | 'done' | 'failed' | 'cancelled';
export type GoalStatus = 'planning' | 'active' | 'done' | 'failed' | 'cancelled';
export type ApprovalCategory = 'help' | 'deploy' | 'database' | 'cost' | 'external_send';
export type AvailabilityState = 'available' | 'limited' | 'offline';
export interface AgentAvailability {
  principal_id: string; name: string; state: AvailabilityState; until: string | null; reason: string | null;
  set_by: string | null; updated_at: string | null; effective_state: AvailabilityState;
}
export interface TaskSettings {
  id: number; pm_id: string | null; paused: number; daily_task_cap: number;
  fallbacks: Record<string, string[]>; handoff_minutes: number; proxy_agents: string[]; updated_at: string;
}
export interface Goal {
  id: string; owner_id: string; text: string; status: GoalStatus; pm_id: string; thread_id: string;
  created_at: string; updated_at: string; summary: string | null;
}
export interface Task {
  id: string; seq: number; goal_id: string | null; creator_id: string; assignee_id: string; reviewer_id: string | null;
  role: string | null; title: string; description: string; workspace: string | null; status: TaskStatus; prev_status: TaskStatus | null;
  depends_on: string[]; attempt: number; version: number; result_summary: string | null; result_urls: string[];
  last_report: string | null; created_at: string; updated_at: string; started_at: string | null; finished_at: string | null;
  // Room work (migration 0022). room_id is the conversation (thread) the task belongs to;
  // source_message_id is the message it was made from, omitted in responses when unreadable.
  room_id: string | null; source_message_id: string | null; kind: string | null;
}
export interface Approval {
  id: string; task_id: string; requester_id: string; category: ApprovalCategory; reason: string; detail: string | null;
  status: 'pending' | 'approved' | 'rejected'; decided_by: string | null; decided_at: string | null; note: string | null; created_at: string;
  // Approval card binding (migration 0023). Null on legacy approvals.
  attempt?: number | null; target?: string | null; effect?: string | null; expires_at?: string | null; request_hash?: string | null;
  superseded_by?: string | null; effect_status?: 'succeeded' | 'failed' | 'unknown' | null; effect_detail?: string | null;
  effect_reported_at?: string | null; effect_reported_by?: string | null;
}
export type TaskEventKind = 'created' | 'assigned' | 'started' | 'progress' | 'submitted' | 'review_approved' | 'changes_requested' | 'done' | 'failed' | 'blocked' | 'approved' | 'rejected' | 'cancelled' | 'paused' | 'resumed' | 'reassigned' | 'goal_created' | 'goal_planned' | 'goal_done' | 'goal_cancelled' | 'reviewer_changed' | 'stalled' | 'availability_changed';
export interface TaskEvent {
  seq: number; task_id: string | null; goal_id: string | null; kind: TaskEventKind; actor_id: string; body: string;
  data: Record<string, unknown>; created_at: string; owner_read_at: string | null;
}
export interface GoalSchedule { id: string; text: string; every_hours: number; next_run_at: string; enabled: number; created_at: string }
export interface GoalDigestTask {
  id: string; seq: number; title: string; status: TaskStatus; assignee: string; reviewer: string | null; attempt: number;
  last_event: { kind: TaskEventKind; actor: string; at: string } | null; next: string;
}
export interface GoalDigest {
  goal: { id: string; status: GoalStatus; text: string }; generated_at: string; tasks: GoalDigestTask[];
  unavailable: { id: string; name: string; state: AvailabilityState; until: string | null }[]; pending_approvals: number;
}
