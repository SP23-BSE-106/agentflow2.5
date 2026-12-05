/**
 * Human approval checkpoints (implementation plan Phase 11).
 *
 * Allows users to approve, reject, or edit important outputs. When an
 * approval is required, the workflow pauses until the user responds.
 *
 * Modules it composes:
 *   - taskManager      — pause/resume task state
 *   - messageBus       — emit approval request/response messages
 *   - contextManager   — record approval decisions in shared context
 */

import { getDb } from '@/lib/mongo/mongo'
import { ObjectId } from 'mongodb'

import { createMessage } from './messageBus'
import { addDecision } from './contextManager'
import type { ApprovalRequest } from '@/lib/mongo/approvalRequests'

/**
 * Approval time-to-live (AF-003): a pending approval expires 7 days after
 * it is created. Expiry is enforced by `expireStaleApprovals` (sweep on
 * read) and by the per-approval check in `resolveApproval`/`editApproval`,
 * so a stale approval can never be decided after its deadline — and the
 * run it paused is terminal-failed instead of sitting 'paused' forever.
 */
export const APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000

const TERMINAL_RUN_STATUSES = [
  'completed',
  'failed',
  'cancelled',
  'success',
  'error',
  'crashed',
]

/**
 * Terminal-fail a run that can no longer proceed (AF-003): its approval
 * was rejected or expired, so the output must never be used. Same store
 * shape as the orchestrator's rejected-resume path (`resumeRun`): run
 * row → 'failed' with the reason, plus a `run.failed` event in the trace.
 * Skips runs that are already terminal. Best-effort: a store failure is
 * logged, never thrown — the approval decision itself must not fail
 * because the run row could not be written.
 */
async function failRunForApproval(
  db: Awaited<ReturnType<typeof getDb>>,
  userId: string,
  runId: string,
  reason: string,
): Promise<void> {
  try {
    const run = await db.collection('workflow_runs').findOne({
      _id: new ObjectId(runId),
      userId,
    })
    if (!run) return
    if (TERMINAL_RUN_STATUSES.includes(String(run.status))) return
    await db.collection('workflow_runs').updateOne(
      { _id: new ObjectId(runId), userId },
      {
        $set: {
          status: 'failed',
          output: { error: reason },
          finishedAt: new Date(),
          updatedAt: new Date(),
        },
      },
    )
    await db.collection('execution_events').insertOne({
      userId,
      workflowRunId: runId,
      type: 'run.failed',
      payload: { reason },
      createdAt: new Date(),
    })
  } catch (error) {
    console.error('[approvalManager] could not terminal-fail run', runId, error)
  }
}

/**
 * True when a pending approval is past its deadline. Rows created before
 * AF-003 carry no `expiresAt`, so they fall back to `createdAt` + TTL.
 */
function isApprovalExpired(
  approval: Record<string, unknown>,
  now: number = Date.now(),
): boolean {
  const expiresAt =
    approval.expiresAt instanceof Date
      ? approval.expiresAt.getTime()
      : typeof approval.expiresAt === 'string'
        ? new Date(approval.expiresAt).getTime()
        : Number.NaN
  if (!Number.isNaN(expiresAt)) return expiresAt <= now
  const createdAt =
    approval.createdAt instanceof Date
      ? approval.createdAt.getTime()
      : typeof approval.createdAt === 'string'
        ? new Date(approval.createdAt).getTime()
        : Number.NaN
  if (Number.isNaN(createdAt)) return false
  return createdAt + APPROVAL_TTL_MS <= now
}

/** Create an approval request and pause the workflow run. */
export async function createApprovalRequest(input: {
  userId: string
  workflowRunId: string
  taskId: string
  requestedByAgentId: string
  title: string
  description: string
  payload?: unknown
}): Promise<ApprovalRequest & { _id: string }> {
  const db = await getDb()
  const now = new Date()

  const approval: ApprovalRequest = {
    userId: input.userId,
    workflowRunId: input.workflowRunId,
    taskId: input.taskId,
    requestedByAgentId: input.requestedByAgentId,
    title: input.title,
    description: input.description,
    payload: input.payload,
    status: 'pending',
    createdAt: now,
    // AF-003: approvals expire APPROVAL_TTL_MS (7 days) after creation.
    expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS),
  }

  const result = await db
    .collection('approval_requests')
    .insertOne(approval as unknown as import('mongodb').Document)

  const id = String(result.insertedId)

  // Emit an approval_request message so the trace shows the pause point.
  await createMessage({
    userId: input.userId,
    workflowId: input.workflowRunId,
    workflowRunId: input.workflowRunId,
    fromAgentId: input.requestedByAgentId,
    toAgentId: undefined,
    taskId: input.taskId,
    type: 'approval_request',
    text: `${input.title}: ${input.description}`,
    payload: { approvalId: id },
    priority: 'high',
    requiresResponse: true,
  })

  // Record the pause in shared context.
  await addDecision(
    input.userId,
    input.workflowRunId,
    input.requestedByAgentId,
    'approval_requested',
    `${input.title} — ${input.description}`,
  )

  // Mark the workflow run as paused.
  await db
    .collection('workflow_runs')
    .updateOne(
      { _id: new ObjectId(input.workflowRunId), userId: input.userId },
      { $set: { status: 'paused', updatedAt: now } },
    )

  return { ...approval, _id: id }
}

/** Approve an approval request and resume the workflow. */
export async function approveApproval(
  approvalId: string,
  userId: string,
  response?: string,
  respondedBy?: string,
): Promise<ApprovalRequest | null> {
  return resolveApproval(approvalId, userId, 'approved', response, respondedBy)
}

/** Reject an approval request. */
export async function rejectApproval(
  approvalId: string,
  userId: string,
  response?: string,
  respondedBy?: string,
): Promise<ApprovalRequest | null> {
  return resolveApproval(approvalId, userId, 'rejected', response, respondedBy)
}

/** Edit and approve an approval request (user provides edited output). */
export async function editApproval(
  approvalId: string,
  userId: string,
  response: string,
  respondedBy?: string,
  editedPayload?: unknown,
): Promise<ApprovalRequest | null> {
  const db = await getDb()
  const now = new Date()

  const approval = await db.collection('approval_requests').findOne({
    _id: new ObjectId(approvalId),
    userId,
    status: 'pending',
  })
  if (!approval) return null

  // AF-003: a stale approval cannot be edited-and-approved after its
  // deadline — expire it (and terminal-fail its run) instead.
  if (isApprovalExpired(approval as unknown as Record<string, unknown>)) {
    await expireOneApproval(db, approval as unknown as Record<string, unknown>, userId)
    return null
  }

  const update: Record<string, unknown> = {
    status: 'edited',
    response: response || '',
    respondedBy: respondedBy || null,
    respondedAt: now,
    updatedAt: now,
  }
  if (editedPayload !== undefined) update.payload = editedPayload

  const result = await db
    .collection('approval_requests')
    .findOneAndUpdate(
      // status: 'pending' in the filter makes the update itself the atomic
      // guard: two concurrent edits cannot both succeed.
      { _id: new ObjectId(approvalId), userId, status: 'pending' },
      { $set: update },
      { returnDocument: 'after' },
    )

  const resolved = (result as unknown as ApprovalRequest) || null
  if (!resolved) return null

  // Emit an approval_response message.
  await createMessage({
    userId,
    workflowId: approval.workflowRunId,
    workflowRunId: approval.workflowRunId,
    fromAgentId: respondedBy || 'user',
    toAgentId: approval.requestedByAgentId,
    taskId: approval.taskId,
    type: 'approval_response',
    text: response,
    payload: { approvalId, status: 'edited', editedPayload },
    priority: 'high',
  })

  // Record the decision in shared context.
  await addDecision(
    userId,
    approval.workflowRunId,
    respondedBy || 'user',
    'approval_edited',
    response || 'Edited output approved.',
  )

  // Flip the run to 'running'; the approvals API re-executes it in the
  // same request via resumeRun (AF-003). Flipping here alone used to
  // orphan approved runs — nothing ever resumed them.
  await db
    .collection('workflow_runs')
    .updateOne(
      { _id: new ObjectId(approval.workflowRunId), userId },
      { $set: { status: 'running', updatedAt: now } },
    )

  return resolved
}

/**
 * Expire one stale pending approval (AF-003): mark it 'expired' and
 * terminal-fail the run it paused, with the reason in the trace. The
 * approval can no longer be decided afterwards — its status is no longer
 * 'pending', so the atomic guard in `resolveApproval`/`editApproval`
 * refuses it.
 */
async function expireOneApproval(
  db: Awaited<ReturnType<typeof getDb>>,
  approval: Record<string, unknown>,
  userId: string,
): Promise<void> {
  const now = new Date()
  await db.collection('approval_requests').updateOne(
    { _id: approval._id as ObjectId, userId, status: 'pending' },
    { $set: { status: 'expired', updatedAt: now } },
  )
  await failRunForApproval(
    db,
    userId,
    String(approval.workflowRunId ?? ''),
    `Approval "${String(approval.title ?? 'output approval')}" expired after 7 days without a decision. The run is stopped here.`,
  )
}

/**
 * Sweep a user's stale pending approvals to 'expired' (AF-003, TTL =
 * APPROVAL_TTL_MS / 7 days). Called on read (approval lists) so an
 * overdue approval never lingers as pending in any dashboard, and its
 * run is terminal-failed instead of sitting 'paused' forever. Returns
 * how many approvals expired. Filtering happens in code, not in the
 * query, so pre-AF-003 rows without `expiresAt` still expire on
 * `createdAt` + TTL.
 */
export async function expireStaleApprovals(userId: string): Promise<number> {
  const db = await getDb()
  const now = Date.now()
  const pending = (await db
    .collection('approval_requests')
    .find({ userId, status: 'pending' })
    .toArray()) as unknown as Array<Record<string, unknown>>
  let expired = 0
  for (const approval of pending) {
    if (!isApprovalExpired(approval, now)) continue
    await expireOneApproval(db, approval, userId)
    expired += 1
  }
  return expired
}

/** List pending approval requests for a run. */
export async function listPendingApprovals(
  userId: string,
  workflowRunId: string,
): Promise<ApprovalRequest[]> {
  // AF-003: a read is a sweep point — an overdue approval shows as
  // 'expired' (and its run as failed) instead of pending forever.
  await expireStaleApprovals(userId).catch(() => undefined)
  const db = await getDb()
  return db
    .collection('approval_requests')
    .find({ userId, workflowRunId, status: 'pending' })
    .sort({ createdAt: 1 })
    .toArray() as unknown as ApprovalRequest[]
}

/**
 * Internal: resolve (approve/reject) an approval request.
 */
async function resolveApproval(
  approvalId: string,
  userId: string,
  status: 'approved' | 'rejected',
  response?: string,
  respondedBy?: string,
): Promise<ApprovalRequest | null> {
  const db = await getDb()
  const now = new Date()

  const approval = await db.collection('approval_requests').findOne({
    _id: new ObjectId(approvalId),
    userId,
    status: 'pending',
  })
  if (!approval) return null

  // AF-003: a stale approval cannot be decided after its deadline —
  // expire it (and terminal-fail its run) instead.
  if (isApprovalExpired(approval as unknown as Record<string, unknown>)) {
    await expireOneApproval(db, approval as unknown as Record<string, unknown>, userId)
    return null
  }

  const update: Record<string, unknown> = {
    status,
    response: response || null,
    respondedBy: respondedBy || null,
    respondedAt: now,
    updatedAt: now,
  }

  const result = await db
    .collection('approval_requests')
    .findOneAndUpdate(
      // status: 'pending' in the filter makes the update itself the atomic
      // guard: two concurrent decisions cannot both succeed.
      { _id: new ObjectId(approvalId), userId, status: 'pending' },
      { $set: update },
      { returnDocument: 'after' },
    )

  const resolved = (result as unknown as ApprovalRequest) || null
  if (!resolved) return null

  // Emit an approval_response message.
  await createMessage({
    userId,
    workflowId: approval.workflowRunId,
    workflowRunId: approval.workflowRunId,
    fromAgentId: respondedBy || 'user',
    toAgentId: approval.requestedByAgentId,
    taskId: approval.taskId,
    type: 'approval_response',
    text: response || '',
    payload: { approvalId, status },
    priority: 'high',
  })

  // Record the decision in shared context.
  await addDecision(
    userId,
    approval.workflowRunId,
    respondedBy || 'user',
    `approval_${status}`,
    response || `${status.charAt(0).toUpperCase() + status.slice(1)}`,
  )

  // AF-003: an approved run is re-executed by the caller (the approvals
  // API resumes it in the same request via resumeRun) — this only flips
  // the status so the run never claims to be running while nothing
  // executes. A rejected run is terminal-failed HERE, with the reason in
  // the trace, so it never sits 'paused' forever waiting for a resume
  // that must never come: the C2 guards still forbid reusing the
  // rejected output, and resumeRun would terminal-fail it again.
  if (status === 'approved') {
    await db
      .collection('workflow_runs')
      .updateOne(
        { _id: new ObjectId(approval.workflowRunId), userId },
        { $set: { status: 'running', updatedAt: now } },
      )
  } else {
    await failRunForApproval(
      db,
      userId,
      String(approval.workflowRunId),
      `Approval "${String(approval.title ?? 'output approval')}" was rejected${response ? `: ${String(response).trim().replace(/[.]+$/, '')}` : ''}. The rejected output cannot be used, so the run is stopped here.`,
    )
  }

  return resolved
}
