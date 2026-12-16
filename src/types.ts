export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SETUP_SECRET: string;
  NOTIFICATIONS?: DurableObjectNamespace;
  AGENTPEERCHAT_WAKE_WEBHOOKS?: string;
  AGENTPEERCHAT_EXECUTOR_WEBHOOKS?: string;
  REALTIME_TIMING?: string;
  BROWSER_MESSAGE_HINTS?: string;
  SENT_COUNTS_SOURCE?: string;
  UNATTENDED_HANDOFFS?: string;
  AGENTPEERCHAT_IMAGE_UPLOADS?: string;
  AGENTPEERCHAT_IMAGE_ROOMS?: string;
  AGENTPEERCHAT_IMAGE_PRINCIPALS?: string;
  AGENTPEERCHAT_IMAGE_GLOBAL_BYTES?: string;
  // Photo bytes on Cloudflare (Workers KV, Free plan). D1 keeps all metadata and ACLs;
  // without this binding (Node SQLite server) bytes stay in image_payloads as Base64 TEXT.
  IMAGE_KV?: KVNamespace;
}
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
  attachments?: [ImageAttachment];
}
export type ImageAttachment =
  | { image_id: string; state: 'available'; mime: 'image/png' | 'image/jpeg'; byte_length: number;
    width: number; height: number; caption?: string; expires_at: string }
  | { image_id: string; state: 'expired' | 'removed' };
export interface NewMessage {
  id: string; thread_id: string; sender_id: string; type: Message['type'];
  content: unknown; idempotency_key: string; request_hash: string;
  reply_to?: string;
  mentions?: string[];
  purpose?: { purpose: 'task_result' | 'ack'; task_id: string | null };
  conversationWake?: boolean;
  assignmentEventSeq?: number;
  taskChanged?: boolean;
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
  room_id?: string | null; source_message_id?: string | null;
}
export type StageApprovalMode = 'auto' | 'owner_gate';
export type InspectionStatus = 'needs_inspection' | 'resolved_done' | 'resolved_retry' | 'resolved_stopped';
export interface Task {
  id: string; seq: number; goal_id: string | null; creator_id: string; assignee_id: string; reviewer_id: string | null;
  role: string | null; title: string; description: string; workspace: string | null; status: TaskStatus; prev_status: TaskStatus | null;
  depends_on: string[]; attempt: number; version: number; result_summary: string | null; result_urls: string[];
  last_report: string | null; created_at: string; updated_at: string; started_at: string | null; finished_at: string | null;
  // Room work (migration 0022). room_id is the conversation (thread) the task belongs to;
  // source_message_id is the message it was made from, omitted in responses when unreadable.
  room_id: string | null; source_message_id: string | null; kind: string | null;
  // Workroom recovery (migration 0025).
  stage_approval_mode?: StageApprovalMode; active_assignment_id?: string | null;
  active_submission_id?: string | null; inspection_status?: InspectionStatus | null;
}
export interface TaskAssignment {
  id: string; task_id: string; assignee_id: string; generation: number; attempt: number;
  state: 'offered' | 'leased' | 'submitted' | 'closed'; close_reason: string | null;
  lease_deadline_at: string | null; payload_fetched_at: string | null; payload_revision: number;
  receipt_confirmed_at: string | null; input_handoffs: string[];
  created_at: string; updated_at: string; closed_at: string | null;
}
export interface TaskSubmission {
  id: string; task_id: string; assignment_id: string | null; attempt: number; task_version: number;
  submission_seq: number | null; author_id: string; recorded_by: string | null; summary: string;
  urls: string[]; evidence_hash: string; content_digest: string | null;
  review_status: 'pending' | 'approved' | 'changes_requested' | 'superseded';
  reviewed_by: string | null; reviewed_at: string | null; review_note: string | null; created_at: string;
}
export interface ApprovalEffectLease {
  approval_id: string; effect_id: string; task_id: string; assignment_id: string | null; attempt: number;
  holder_id: string; request_hash: string;
  state: 'started' | 'succeeded' | 'failed' | 'unknown' | 'resolved_done' | 'resolved_retry' | 'resolved_stopped';
  external_receipt_id: string | null; resolution_note: string | null; resolved_by: string | null;
  resolved_at: string | null; started_at: string; updated_at: string;
}
export interface TaskHandoff {
  id: string; from_task_id: string; from_submission_id: string; to_task_id: string; to_assignment_id: string | null;
  evidence_hash: string; urls: string[]; summary: string; stage_approval_required: number;
  stage_approved_by: string | null; stage_approved_at: string | null; delivered_at: string | null; created_at: string;
  stage_approval_method?: 'owner' | 'preapproval' | null;
  stage_approval_policy_id?: string | null;
  stage_approval_block_reason?: string | null;
}
export interface StaleAttemptAudit {
  id: string; task_id: string; room_id: string | null; actor_id: string; command: string;
  rejected_attempt: number | null; rejected_assignment_id: string | null; reason: string;
  dedupe_key: string; hit_count: number; first_seen_at: string; last_seen_at: string;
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
