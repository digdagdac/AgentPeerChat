import type { Env, Task } from './types';
import type { Mutation } from './tasks';
import { fail, hash, id } from './security';

export const UNATTENDED_ROOM = 'thr_8a974b91956e4f06a83d3f846a37d561';
export const unattendedEnabled = (env: Env) => env.UNATTENDED_HANDOFFS === '1';
export const unattendedDependencyReady = `NOT EXISTS(
  SELECT 1 FROM unattended_plan_stages stage WHERE stage.task_id=t.id AND stage.from_task_id IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM task_handoffs h WHERE h.from_task_id=stage.from_task_id AND h.to_task_id=t.id AND h.stage_approved_at IS NOT NULL))`;
const syntheticKind = 'synthetic';
const hour = 60 * 60 * 1000;
const scalarTypes = new Set(['boolean', 'integer', 'number', 'string']);
type ScalarType = 'boolean' | 'integer' | 'number' | 'string';
type OutputSchema = { type: 'object'; properties: Record<string, { type: ScalarType }>; required: string[]; additionalProperties: false };
type ApprovedStage = { task: Task; predecessor: string | null; schema: OutputSchema };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function outputSchema(value: unknown): OutputSchema {
  const schema = record(value), properties = record(schema?.properties);
  if (!schema || !properties || schema.type !== 'object' || schema.additionalProperties !== false
    || !Array.isArray(schema.required) || Object.keys(schema).length !== 4) {
    fail(400, 'invalid_output_schema', 'Require an object schema with properties, required, and additionalProperties set to false.');
  }
  const fields = Object.entries(properties);
  if (fields.length < 1 || fields.length > 20 || !fields.every(([name, definition]) => {
    const field = record(definition);
    return /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(name) && field && Object.keys(field).length === 1 && scalarTypes.has(String(field.type));
  }) || !schema.required.every(name => typeof name === 'string' && Object.hasOwn(properties, name))
    || new Set(schema.required).size !== schema.required.length) {
    fail(400, 'invalid_output_schema', 'Use up to 20 named boolean, integer, number or string properties and list the required names.');
  }
  return schema as OutputSchema;
}

export function prepareUnattendedPlan(m: Mutation, roomId: string, tasks: Task[], refs: Map<string, string>, value: unknown): ApprovedStage[] {
  if (m.p.kind !== 'owner') fail(403, 'owner_only', 'Only the owner can preapprove a plan.');
  if (roomId !== UNATTENDED_ROOM || !unattendedEnabled(m.env)) fail(403, 'unattended_unavailable', 'Unattended handoffs are unavailable for this plan.');
  const data = record(value), schemas = record(data?.output_schemas);
  if (!schemas || !Array.isArray(data?.links) || Object.keys(schemas).length !== tasks.length
    || tasks.length < 2 || data.links.length !== tasks.length - 1) {
    fail(400, 'invalid_unattended_plan', 'Preapprove exact links and an output schema for each task ref.');
  }
  const byId = new Map(tasks.map(task => [task.id, task]));
  const schemasById = new Map(Object.entries(schemas).map(([ref, schema]) => [refs.get(ref), outputSchema(schema)]));
  const links = new Map<string, string>();
  for (const entry of data.links) {
    const link = record(entry);
    const from = typeof link?.from === 'string' ? refs.get(link.from) : undefined;
    const to = typeof link?.to === 'string' ? refs.get(link.to) : undefined;
    if (!from || !to || links.has(to) || !byId.has(from) || !byId.has(to)) {
      fail(400, 'invalid_unattended_plan', 'Each approved link must name two plan tasks and have a unique destination.');
    }
    links.set(to, from);
    byId.get(from)!.stage_approval_mode = 'owner_gate';
  }
  return tasks.map(task => {
    const predecessor = links.get(task.id) ?? null, schema = schemasById.get(task.id);
    if (!schema || task.kind !== syntheticKind || task.workspace !== null
      || task.depends_on.length !== Number(predecessor !== null) || (predecessor && task.depends_on[0] !== predecessor)) {
      fail(400, 'invalid_unattended_plan', 'Use synthetic tasks without a workspace and approve exactly the dependencies of the plan.');
    }
    return { task, predecessor, schema };
  });
}

export function registerUnattendedPlan(m: Mutation, roomId: string, goalId: string, stages: ApprovedStage[]) {
  const approvalId = id('upa');
  const bindings = JSON.stringify(stages.map(({ task, predecessor, schema }) => ({
    task_id: task.id, from_task_id: predecessor, assignment_id: task.active_assignment_id,
    assignee_id: task.assignee_id, reviewer_id: task.reviewer_id, task_kind: task.kind, output_schema: schema
  })));
  m.guard("EXISTS(SELECT 1 FROM principals WHERE id=? AND kind='owner' AND active=1)", m.p.id);
  m.guard(`NOT EXISTS(SELECT 1 FROM json_each(?) stage
    WHERE NOT EXISTS(SELECT 1 FROM principals p JOIN thread_members tm ON tm.principal_id=p.id
      WHERE p.id=stage.value->>'assignee_id' AND p.kind='agent' AND p.active=1 AND tm.thread_id=?)
    OR EXISTS(SELECT 1 FROM task_settings s,json_each(s.proxy_agents) proxy WHERE s.id=1 AND proxy.value=stage.value->>'assignee_id'))`,
    bindings, roomId);
  m.add(`INSERT INTO unattended_plan_approvals(id,goal_id,room_id,owner_id,plan_version,approved_at,expires_at)
    SELECT ?,?,?,?,1,at,at+? FROM (SELECT CAST(unixepoch('now','subsec')*1000 AS INTEGER) AS at)`,
    approvalId, goalId, roomId, m.p.id, 24 * hour);
  m.add(`INSERT INTO unattended_plan_stages(task_id,approval_id,from_task_id,assignment_id,assignee_id,reviewer_id,task_kind,output_schema)
    SELECT value->>'task_id',?,value->>'from_task_id',value->>'assignment_id',value->>'assignee_id',
      value->>'reviewer_id',value->>'task_kind',value->'output_schema' FROM json_each(?)`, approvalId, bindings);
}

function normalizedResult(value: unknown, schema: OutputSchema): string | null {
  const result = record(value);
  if (!result || !schema.required.every(name => Object.hasOwn(result, name))) return null;
  const fields = Object.entries(result);
  if (!fields.every(([name, field]) => {
    if (!Object.hasOwn(schema.properties, name)) return false;
    const expected = schema.properties[name].type;
    if (expected === 'integer') return Number.isSafeInteger(field);
    if (expected === 'number') return typeof field === 'number' && Number.isFinite(field);
    return typeof field === expected;
  })) return null;
  const normalized = JSON.stringify(Object.fromEntries(Object.keys(result).sort().map(name => [name, result[name]])));
  return normalized.length <= 4000 ? normalized : null;
}

export async function captureUnattendedSubmission(m: Mutation, task: Task, submissionId: string, body: Record<string, unknown>) {
  if (task.room_id !== UNATTENDED_ROOM || !unattendedEnabled(m.env)) return;
  const stage = await m.env.DB.prepare('SELECT from_task_id,output_schema FROM unattended_plan_stages WHERE task_id=?')
    .bind(task.id).first<{ from_task_id: string | null; output_schema: string }>();
  if (!stage) return;
  const proof = record(body.unattended);
  const output = proof && normalizedResult(proof.result, JSON.parse(stage.output_schema) as OutputSchema);
  const revision = Number.isSafeInteger(proof?.input_revision) ? proof!.input_revision as number : null;
  const priorId = typeof proof?.previous_submission_id === 'string' && /^sub_[a-zA-Z0-9_]{1,76}$/.test(proof.previous_submission_id) ? proof.previous_submission_id : null;
  const priorHash = typeof proof?.previous_result_hash === 'string' && /^[a-f0-9]{64}$/.test(proof.previous_result_hash) ? proof.previous_result_hash : null;
  const priorValid = stage.from_task_id ? priorId && priorHash : proof?.previous_submission_id === null && proof.previous_result_hash === null;
  const resultHash = output && await hash(JSON.stringify([task.id, task.active_assignment_id, task.attempt, revision, priorId, priorHash, JSON.parse(output)]));
  let reason = null;
  if (!proof) reason = 'missing_submission_binding';
  else if (body.assignment_id !== task.active_assignment_id || body.expected_attempt !== task.attempt || revision === null) reason = 'assignment_binding';
  else if (!output) reason = 'output_schema';
  else if (!priorValid || ('result_hash' in proof && proof.result_hash !== resultHash)) reason = 'result_integrity';
  m.add(`INSERT INTO unattended_submission_evidence(submission_id,input_revision,previous_submission_id,previous_result_hash,result_json,result_hash,blocked_reason)
    SELECT ?,?,?,?,?,?,CASE WHEN ? IS NOT NULL THEN ?
      WHEN NOT EXISTS(SELECT 1 FROM task_assignments a WHERE a.id=? AND a.task_id=? AND a.attempt=? AND a.payload_revision=?
        AND a.state IN ('offered','leased')) THEN 'input_revision'
      ELSE NULL END`, submissionId, revision, priorId, priorHash, output, resultHash, reason, reason,
    task.active_assignment_id ?? null, task.id, task.attempt, revision);
}

export function consumeUnattendedHandoffs(m: Mutation, task: Task, submissionId: string, submissionVersion: number) {
  if (task.room_id !== UNATTENDED_ROOM || task.stage_approval_mode !== 'owner_gate') return;
  m.add(`WITH decision AS (
    SELECT h.id, p.id AS policy_id, CASE
      WHEN ?=0 THEN 'feature_disabled'
      WHEN p.revoked_at IS NOT NULL THEN 'approval_revoked'
      WHEN p.invalidated_reason IS NOT NULL THEN p.invalidated_reason
      WHEN p.expires_at<=CAST(unixepoch('now','subsec')*1000 AS INTEGER) THEN 'approval_expired'
      WHEN p.room_id IS NOT t.room_id OR p.goal_id IS NOT t.goal_id OR p.room_id IS NOT n.room_id OR p.goal_id IS NOT n.goal_id THEN 'plan_changed'
      WHEN NOT EXISTS(SELECT 1 FROM principals owner WHERE owner.id=p.owner_id AND owner.kind='owner' AND owner.active=1)
        OR EXISTS(SELECT 1 FROM unattended_plan_stages stage
          JOIN principals pr ON pr.id=stage.assignee_id
          WHERE stage.approval_id=p.id AND (pr.active<>1 OR pr.kind<>'agent' OR NOT EXISTS(
            SELECT 1 FROM thread_members member WHERE member.thread_id=p.room_id AND member.principal_id=stage.assignee_id)
            OR stage.reviewer_id IS NOT NULL AND NOT EXISTS(
              SELECT 1 FROM thread_members member JOIN principals reviewer ON reviewer.id=member.principal_id
              WHERE member.thread_id=p.room_id AND member.principal_id=stage.reviewer_id AND reviewer.active=1)))
        THEN 'membership_changed'
      WHEN s.recorded_by IS NOT NULL OR s.author_id IS NOT f.assignee_id
        OR EXISTS(SELECT 1 FROM task_settings cfg,json_each(cfg.proxy_agents) proxy WHERE cfg.id=1 AND proxy.value=s.author_id)
        THEN 'proxy_submission'
      WHEN t.status<>'done' OR t.active_submission_id IS NOT s.id OR s.review_status<>'approved'
        OR s.task_version<>? OR s.reviewed_by IS NOT f.reviewer_id OR t.reviewer_id IS NOT f.reviewer_id THEN 'review_binding'
      WHEN a.id IS NOT f.assignment_id OR a.id IS NOT s.assignment_id OR a.task_id IS NOT t.id OR a.state IS NOT 'submitted'
        OR a.assignee_id IS NOT f.assignee_id OR a.generation<>1 OR a.attempt IS NOT t.attempt OR s.attempt IS NOT a.attempt
        OR b.id IS NOT d.assignment_id OR b.id IS NOT h.to_assignment_id OR b.task_id IS NOT n.id OR b.state IS NOT 'offered'
        OR b.assignee_id IS NOT d.assignee_id OR b.generation<>1 OR b.attempt IS NOT n.attempt OR n.status<>'waiting'
        THEN 'assignment_changed'
      WHEN t.kind IS NOT f.task_kind OR n.kind IS NOT d.task_kind OR json_array_length(n.depends_on)<>1
        OR json_extract(n.depends_on,'$[0]') IS NOT t.id THEN 'plan_changed'
      WHEN t.inspection_status='needs_inspection' OR n.inspection_status='needs_inspection'
        OR EXISTS(SELECT 1 FROM approvals ap JOIN unattended_plan_stages stage ON stage.task_id=ap.task_id WHERE stage.approval_id=p.id)
        OR EXISTS(SELECT 1 FROM approval_effect_leases lease JOIN unattended_plan_stages stage ON stage.task_id=lease.task_id WHERE stage.approval_id=p.id)
        THEN 'effects_or_rejection'
      WHEN EXISTS(SELECT 1 FROM task_settings WHERE id=1 AND paused=1) THEN 'tasks_paused'
      WHEN EXISTS(SELECT 1 FROM task_submissions rejected WHERE rejected.task_id=t.id AND rejected.review_status='changes_requested')
        THEN 'review_rejected'
      WHEN e.submission_id IS NULL THEN 'missing_submission_binding'
      WHEN e.blocked_reason IS NOT NULL THEN e.blocked_reason
      WHEN e.input_revision IS NOT a.payload_revision OR b.payload_revision<>1 OR json_array_length(b.input_handoffs)<>0 THEN 'input_revision'
      WHEN e.result_hash IS NULL OR e.result_json IS NULL OR s.evidence_hash IS NOT h.evidence_hash OR json_array_length(s.urls)<>0 THEN 'result_integrity'
      WHEN f.from_task_id IS NOT NULL AND NOT EXISTS(
        SELECT 1 FROM unattended_handoff_receipts r WHERE r.approval_id=p.id AND r.to_assignment_id=a.id
         AND r.from_task_id=f.from_task_id AND r.to_task_id=t.id AND r.submission_id=e.previous_submission_id
         AND r.result_hash=e.previous_result_hash AND json_array_length(a.input_handoffs)=1
         AND json_extract(a.input_handoffs,'$[0]')=r.submission_id) THEN 'result_integrity'
      ELSE NULL END AS reason
    FROM task_handoffs h
    JOIN unattended_plan_stages f ON f.task_id=h.from_task_id
    JOIN unattended_plan_stages d ON d.task_id=h.to_task_id AND d.from_task_id=f.task_id AND d.approval_id=f.approval_id
    JOIN unattended_plan_approvals p ON p.id=f.approval_id
    JOIN tasks t ON t.id=h.from_task_id JOIN tasks n ON n.id=h.to_task_id
    JOIN task_submissions s ON s.id=h.from_submission_id
    LEFT JOIN task_assignments a ON a.id=t.active_assignment_id LEFT JOIN task_assignments b ON b.id=n.active_assignment_id
    LEFT JOIN unattended_submission_evidence e ON e.submission_id=s.id
    WHERE h.from_submission_id=? AND h.stage_approval_required=1 AND h.stage_approved_at IS NULL
  )
  UPDATE task_handoffs AS h SET stage_approval_policy_id=decision.policy_id,stage_approval_block_reason=decision.reason
  FROM decision WHERE h.id=decision.id`, Number(unattendedEnabled(m.env)), submissionVersion, submissionId);
  m.add(`INSERT INTO unattended_handoff_receipts(approval_id,plan_version,from_task_id,to_task_id,from_assignment_id,to_assignment_id,
      handoff_id,submitter_id,reviewer_id,acting_principal,submission_id,result_hash,consumed_at)
    SELECT p.id,p.plan_version,h.from_task_id,h.to_task_id,s.assignment_id,h.to_assignment_id,h.id,s.author_id,s.reviewed_by,
      'hub',s.id,e.result_hash,strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM task_handoffs h JOIN unattended_plan_approvals p ON p.id=h.stage_approval_policy_id
    JOIN task_submissions s ON s.id=h.from_submission_id JOIN unattended_submission_evidence e ON e.submission_id=s.id
    WHERE s.id=? AND h.stage_approved_at IS NULL AND h.stage_approval_block_reason IS NULL
    ON CONFLICT(approval_id,from_task_id,to_task_id) DO NOTHING`, submissionId);
  m.add(`UPDATE task_assignments AS a SET input_handoffs=json_array(r.submission_id),payload_revision=payload_revision+1,payload_fetched_at=NULL,updated_at=r.consumed_at
    FROM unattended_handoff_receipts r JOIN task_handoffs h ON h.id=r.handoff_id
    WHERE r.submission_id=? AND h.stage_approved_at IS NULL AND a.id=r.to_assignment_id`, submissionId);
  m.add(`UPDATE task_handoffs AS h SET stage_approval_method='preapproval',stage_approved_at=r.consumed_at,delivered_at=r.consumed_at
    FROM unattended_handoff_receipts r WHERE r.submission_id=? AND h.id=r.handoff_id AND h.stage_approved_at IS NULL`, submissionId);
}

export const unattendedApproval = (goalId: string) => `(SELECT json_object('id',id,'goal_id',goal_id,'room_id',room_id,
  'owner_id',owner_id,'plan_version',plan_version,'approved_at',approved_at,'expires_at',expires_at,
  'revoked_at',revoked_at,'invalidated_reason',invalidated_reason)
  FROM unattended_plan_approvals WHERE goal_id='${goalId}')`;

export async function unattendedPlanStatus(env: Env, goalId: string) {
  const approval = await env.DB.prepare('SELECT * FROM unattended_plan_approvals WHERE goal_id=?').bind(goalId).first<{ id: string }>();
  if (!approval) return null;
  const [links, receipts] = await Promise.all([
    env.DB.prepare(`SELECT s.from_task_id,s.task_id AS to_task_id,h.stage_approval_method,h.stage_approved_at,h.stage_approval_block_reason
      FROM unattended_plan_stages s LEFT JOIN tasks t ON t.id=s.from_task_id
      LEFT JOIN task_handoffs h ON h.from_submission_id=t.active_submission_id AND h.to_task_id=s.task_id
      WHERE s.approval_id=? AND s.from_task_id IS NOT NULL`).bind(approval.id).all(),
    env.DB.prepare('SELECT * FROM unattended_handoff_receipts WHERE approval_id=? ORDER BY consumed_at,to_task_id').bind(approval.id).all()
  ]);
  return { preapproval: approval, links: links.results, handoff_receipts: receipts.results };
}

export function unattendedResult(taskId: string, resultSql: string) {
  return `CASE WHEN EXISTS(SELECT 1 FROM unattended_handoff_receipts WHERE from_task_id='${taskId}') THEN
    json_set(json(${resultSql}),'$.handoff_receipts',json((SELECT json_group_array(json_object(
      'approval_id',approval_id,'plan_version',plan_version,'from_task_id',from_task_id,'to_task_id',to_task_id,
      'from_assignment_id',from_assignment_id,'to_assignment_id',to_assignment_id,'handoff_id',handoff_id,
      'submitter_id',submitter_id,'reviewer_id',reviewer_id,'acting_principal',acting_principal,
      'submission_id',submission_id,'result_hash',result_hash,'consumed_at',consumed_at
    )) FROM unattended_handoff_receipts WHERE from_task_id='${taskId}'))) ELSE ${resultSql} END`;
}

export async function unattendedAssignment(env: Env, task: Task, assignmentId: string | null) {
  if (task.room_id !== UNATTENDED_ROOM || !assignmentId) return null;
  const stage = await env.DB.prepare(`SELECT p.id AS approval_id,p.plan_version,d.output_schema,r.submission_id,r.result_hash,e.result_json
    FROM unattended_plan_stages d JOIN unattended_plan_approvals p ON p.id=d.approval_id
    LEFT JOIN unattended_handoff_receipts r ON r.to_assignment_id=d.assignment_id
    LEFT JOIN unattended_submission_evidence e ON e.submission_id=r.submission_id
    WHERE d.task_id=? AND d.assignment_id=?`).bind(task.id, assignmentId)
    .first<{ approval_id: string; plan_version: number; output_schema: string; submission_id: string | null; result_hash: string | null; result_json: string | null }>();
  return stage && { approval_id: stage.approval_id, plan_version: stage.plan_version, output_schema: JSON.parse(stage.output_schema) as OutputSchema,
    input: stage.result_json === null ? null : { submission_id: stage.submission_id, result_hash: stage.result_hash, result: JSON.parse(stage.result_json) } };
}
