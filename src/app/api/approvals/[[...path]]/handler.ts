import { NextRequest, NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { rateLimit, getClientIp } from '@/lib/rateLimit'
import { isCrossOriginRequest } from '@/lib/originCheck'
import {
  approveApproval,
  rejectApproval,
  editApproval,
  expireStaleApprovals,
} from '@/lib/orchestration/approvalManager'
import { resumeRun } from '@/lib/orchestration/orchestrator'
import { GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'

/**
 * AF-003: after an approve/edit flips the run to 'running', re-execute it
 * in this same request through the existing resume path — approving used
 * to orphan the run (nothing resumed it; the stale-run sweeper marked it
 * `crashed` after 30 minutes). The approval decision is already committed
 * by then, so a resume failure does NOT un-approve it: the run is put
 * back to 'paused' (never left claiming 'running' while nothing
 * executes) and the caller gets `resumed: false` + a `resumeError`, so
 * the dashboard can offer "Resume now".
 */
async function resumeApprovedRun(
  userId: string,
  workflowRunId: string,
): Promise<{ resumed: boolean; run?: unknown; resumeError?: string }> {
  try {
    const result = await resumeRun({ runId: workflowRunId, userId })
    return { resumed: true, run: result }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Resume failed'
    // Put the run back to 'paused' so it is not marked crashed as a
    // stale 'running' run, and so the user can retry from the dashboard.
    try {
      const db = await getDb()
      await db
        .collection('workflow_runs')
        .updateOne(
          { _id: new ObjectId(workflowRunId), userId },
          { $set: { status: 'paused', updatedAt: new Date() } },
        )
    } catch {
      // Best-effort: the resume error below is what the caller acts on.
    }
    console.error('[approvals] approved run could not be resumed', workflowRunId, message)
    return {
      resumed: false,
      // 'Cannot resume …' is a product verdict, safe to repeat; anything
      // else is a server failure, answered generically.
      resumeError: message.startsWith('Cannot resume')
        ? message
        : 'The run could not be resumed. Use Resume now to try again.',
    }
  }
}

async function getAuthenticatedUserId(): Promise<string | null> {
  const token = await getSessionTokenFromCookies()
  if (!token) return null
  try {
    return (await verifyJwtSession(token)).sub
  } catch {
    return null
  }
}

function isValidId(id: string): boolean {
  return ObjectId.isValid(id)
}

/**
 * `/api/approvals` handler:
 *
 *   GET    /api/approvals                      — list approvals (query: ?runId=...)
 *   POST   /api/approvals/:approvalId/approve
 *   POST   /api/approvals/:approvalId/reject
 *   POST   /api/approvals/:approvalId/edit
 */

export async function handle(
  request: NextRequest,
  method: string,
  path: string[],
): Promise<Response> {
  // Approvals move a run forward, so the mutating actions are throttled
  // (30/min) on top of a general 60/min cap for the whole handler.
  // Cross-site POSTs are refused; the dashboard calls this same-origin.
  if (method === 'POST' && isCrossOriginRequest(request)) {
    return NextResponse.json({ error: 'Cross-origin requests are not allowed here.' }, { status: 403 })
  }
  const ip = getClientIp(request)
  const rl = await rateLimit(`approvals:${ip}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.retryAfterMs },
      { status: 429 },
    )
  }

  const userId = await getAuthenticatedUserId()
  if (!userId) {
    return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
  }

  const db = await getDb()

  // GET /api/approvals — list approvals (optionally filtered by runId).
  // AF-003: a read is an expiry sweep point, and the list returns ALL
  // statuses, not just pending — the dashboard's history (rejected /
  // expired decisions) was empty before because only pending rows were
  // ever returned.
  if (path.length === 0 && method === 'GET') {
    const url = new URL(request.url)
    const runId = url.searchParams.get('runId')

    await expireStaleApprovals(userId).catch(() => undefined)

    const filter: Record<string, unknown> = { userId }
    if (runId && isValidId(runId)) filter.workflowRunId = runId

    const approvals = await db
      .collection('approval_requests')
      .find(filter)
      .sort({ createdAt: 1 })
      .toArray()

    return NextResponse.json(approvals)
  }

  // POST /api/approvals/:approvalId/approve | reject | edit
  if (path.length === 2 && method === 'POST') {
    const writeRl = await rateLimit(`approvals:write:${ip}`, { windowMs: 60_000, max: 30 })
    if (!writeRl.ok) {
      return NextResponse.json(
        { error: 'Too many requests', retryAfterMs: writeRl.retryAfterMs },
        { status: 429 },
      )
    }
    const [approvalId, action] = path
    if (!isValidId(approvalId)) {
      return NextResponse.json({ error: 'Invalid approval ID' }, { status: 400 })
    }
    if (action !== 'approve' && action !== 'reject' && action !== 'edit') {
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
    }

    const { response, respondedBy, editedPayload } = body

    switch (action) {
      case 'approve': {
        const result = await approveApproval(approvalId, userId, response, respondedBy)
        if (!result) {
          return NextResponse.json({ error: 'Approval request not found' }, { status: 404 })
        }
        // AF-003: re-execute the run now — approving alone used to leave
        // it 'running' with nothing executing.
        const resumed = await resumeApprovedRun(userId, String(result.workflowRunId))
        return NextResponse.json({ ok: true, status: 'approved', approval: result, ...resumed })
      }
      case 'reject': {
        const result = await rejectApproval(approvalId, userId, response, respondedBy)
        if (!result) {
          return NextResponse.json({ error: 'Approval request not found' }, { status: 404 })
        }
        // AF-003: reject terminal-fails the run (status 'failed' + a
        // run.failed event) — it never sits 'paused' forever.
        return NextResponse.json({ ok: true, status: 'rejected', approval: result, runStatus: 'failed' })
      }
      case 'edit': {
        const result = await editApproval(
          approvalId,
          userId,
          typeof response === 'string' ? response : '',
          respondedBy,
          editedPayload,
        )
        if (!result) {
          return NextResponse.json({ error: 'Approval request not found' }, { status: 404 })
        }
        const resumed = await resumeApprovedRun(userId, String(result.workflowRunId))
        return NextResponse.json({ ok: true, status: 'edited', approval: result, ...resumed })
      }
      default:
        return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }
  }

  return NextResponse.json({ error: 'Not found' }, { status: 404 })
}
