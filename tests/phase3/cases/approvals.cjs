/**
 * Approval contract tests (P3-2).
 *
 * Fixed behaviour under test (P0-6, owned by Lane A; AF-003 repair):
 * - POST /api/approvals/:id/approve|reject|edit routes correctly
 *   (2-segment path); approve marks the approval approved AND re-executes
 *   the run in the same request (approve alone used to flip the run to
 *   'running' and orphan it); reject terminal-fails the run ('failed' +
 *   a run.failed event) instead of leaving it 'paused' forever; edit
 *   stores the edited payload and likewise resumes.
 * - Approving then resuming re-executes the remaining tasks: a task that
 *   was already completed is skipped, a pending task runs to completion
 *   (with the test LLM stand-in answering), and the run finishes. After
 *   AF-003 the approve call itself does the resume — no second call.
 * - Approvals expire 7 days after creation (AF-003): a stale pending
 *   approval shows as 'expired' on read and its run is terminal-failed;
 *   deciding it afterwards 404s.
 * - Human approval checkpoints are only supported in sequential mode
 *   (AF-003): starting a parallel run whose agent requires approval
 *   fails fast with a clear error instead of silently running without
 *   any approval.
 *
 * On the base copy the 2-segment calls 404 (the handler only accepts
 * path.length === 1 and then reads the action from the id segment), and
 * resume only flips a status string, so the pending task never runs.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const approvals = require('@/app/api/approvals/[[...path]]/handler')
const { orchestrate } = require('@/lib/orchestration/orchestrator')

const EVAL_JSON = JSON.stringify({
  accuracy: 0.9,
  relevance: 0.9,
  completeness: 0.9,
  groundedness: 0.9,
  feedback: ['looks good'],
})

async function seedPausedRun() {
  const db = dbFake.__db
  const runId = new ObjectId()
  await db.collection('workflow_runs').insertOne({
    _id: runId,
    userId: jwtFake.USER_A_ID,
    agentId: null,
    status: 'paused',
    createdAt: new Date(),
  })
  return runId
}

async function seedApproval(runId, opts = {}) {
  const db = dbFake.__db
  const approvalId = new ObjectId()
  await db.collection('approval_requests').insertOne({
    _id: approvalId,
    userId: jwtFake.USER_A_ID,
    workflowRunId: String(runId),
    taskId: 'task-1',
    requestedByAgentId: 'agent-1',
    title: 'Approve output',
    description: 'Human approval required.',
    payload: { draft: 'original' },
    status: 'pending',
    createdAt: opts.createdAt || new Date(),
    ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
  })
  return approvalId
}

test('approvals: POST /:id/approve routes and approves', async () => {
  const runId = await seedPausedRun()
  const approvalId = await seedApproval(runId)
  jwtFake.__setToken('tok-user-a')
  const res = await approvals.handle(
    req(`http://localhost:3000/api/approvals/${approvalId}/approve`, {
      body: { response: 'yes, go ahead' },
    }),
    'POST',
    [String(approvalId), 'approve'],
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.status, 'approved')
  const approval = await dbFake.__db.collection('approval_requests').findOne({ _id: approvalId })
  assert.strictEqual(approval.status, 'approved')
  // AF-003: this run has no agent, so the auto-resume cannot run — the
  // approval still stands, but the run is put back to 'paused' (never
  // left claiming 'running' with nothing executing) and the caller is
  // told the resume failed so it can offer "Resume now".
  assert.strictEqual(body.resumed, false)
  assert.ok(body.resumeError, 'expected a resumeError when auto-resume cannot run')
  const run = await dbFake.__db.collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(run.status, 'paused')
})

test('approvals: POST /:id/reject routes and terminal-fails the run', async () => {
  const runId = await seedPausedRun()
  const approvalId = await seedApproval(runId)
  jwtFake.__setToken('tok-user-a')
  const res = await approvals.handle(
    req(`http://localhost:3000/api/approvals/${approvalId}/reject`, {
      body: { response: 'not good enough' },
    }),
    'POST',
    [String(approvalId), 'reject'],
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.status, 'rejected')
  assert.strictEqual(body.runStatus, 'failed')
  // AF-003: a rejected run is terminal — never 'paused' forever.
  const run = await dbFake.__db.collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(run.status, 'failed')
  assert.ok(
    run.output && typeof run.output.error === 'string' && run.output.error.includes('rejected'),
    `rejected run carries no reason: ${JSON.stringify(run.output)}`,
  )
  assert.ok(run.finishedAt, 'rejected run has no finishedAt')
  const events = await dbFake.__db
    .collection('execution_events')
    .find({ workflowRunId: String(runId), type: 'run.failed' })
    .toArray()
  assert.ok(events.length >= 1, 'no run.failed event was recorded for the rejected run')
})

test('approvals: POST /:id/edit stores the edited payload', async () => {
  const runId = await seedPausedRun()
  const approvalId = await seedApproval(runId)
  jwtFake.__setToken('tok-user-a')
  const res = await approvals.handle(
    req(`http://localhost:3000/api/approvals/${approvalId}/edit`, {
      body: { response: 'edited', editedPayload: { draft: 'edited by human' } },
    }),
    'POST',
    [String(approvalId), 'edit'],
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.status, 'edited')
  const approval = await dbFake.__db.collection('approval_requests').findOne({ _id: approvalId })
  assert.deepStrictEqual(approval.payload, { draft: 'edited by human' })
  // AF-003: like approve, edit re-executes in the same request — and
  // like the approve test above, this run has no agent, so the resume
  // fails honestly and the run is left 'paused', not 'running'.
  assert.strictEqual(body.resumed, false)
  const run = await dbFake.__db.collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(run.status, 'paused')
})

test('approvals: another user cannot approve', async () => {
  const runId = await seedPausedRun()
  const approvalId = await seedApproval(runId)
  jwtFake.__setToken('tok-user-b')
  const res = await approvals.handle(
    req(`http://localhost:3000/api/approvals/${approvalId}/approve`, {
      body: { response: 'yes' },
    }),
    'POST',
    [String(approvalId), 'approve'],
  )
  assert.strictEqual(res.status, 404)
  const approval = await dbFake.__db.collection('approval_requests').findOne({ _id: approvalId })
  assert.strictEqual(approval.status, 'pending')
})

test('approvals: approve re-executes the remaining tasks in the same request', async () => {
  const db = dbFake.__db
  llmFake.__setText(EVAL_JSON)
  jwtFake.__setToken('tok-user-a')

  const agentId = new ObjectId()
  const graph = {
    nodes: [
      { id: 'n1', name: 'Step one', type: 'llm', description: 'first step' },
      { id: 'n2', name: 'Step two', type: 'llm', description: 'second step' },
    ],
    edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
  }
  await db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Worker',
    role: 'researcher',
    workflow: graph,
    status: 'active',
    createdAt: new Date(),
  })

  const runId = new ObjectId()
  await db.collection('workflow_runs').insertOne({
    _id: runId,
    userId: jwtFake.USER_A_ID,
    agentId: String(agentId),
    workflow: graph,
    input: { text: 'resume me' },
    status: 'paused',
    mode: 'sequential',
    startedAt: new Date(),
    createdAt: new Date(),
    metadata: { mode: 'sequential' },
  })
  await db.collection('agent_tasks').insertOne({
    _id: new ObjectId(),
    userId: jwtFake.USER_A_ID,
    workflowRunId: String(runId),
    title: 'Step one',
    status: 'completed',
    output: 'step-one-output',
    createdAt: new Date(),
  })
  await db.collection('agent_tasks').insertOne({
    _id: new ObjectId(),
    userId: jwtFake.USER_A_ID,
    workflowRunId: String(runId),
    title: 'Step two',
    status: 'pending',
    createdAt: new Date(),
  })
  const approvalId = await seedApproval(runId)

  // AF-003: the approve call itself resumes the run — no second call.
  const approved = await approvals.handle(
    req(`http://localhost:3000/api/approvals/${approvalId}/approve`, {
      body: { response: 'go ahead' },
    }),
    'POST',
    [String(approvalId), 'approve'],
  )
  const approvedBody = await readJson(approved)
  assert.strictEqual(approved.status, 200, JSON.stringify(approvedBody))
  assert.strictEqual(approvedBody.resumed, true, JSON.stringify(approvedBody))

  const run = await db.collection('workflow_runs').findOne({ _id: runId })
  assert.ok(
    run.status === 'running' || run.status === 'completed',
    `run status is ${run.status}, expected running or completed`,
  )
  // The completed step must not run again, and the pending step must have
  // been executed to completion (as a task row for this run).
  const stepOneDone = await db
    .collection('agent_tasks')
    .find({ userId: jwtFake.USER_A_ID, workflowRunId: String(runId), title: 'Step one', status: 'completed' })
    .toArray()
  assert.strictEqual(stepOneDone.length, 1, 'the completed step ran again instead of being skipped')
  const stepTwoDone = await db
    .collection('agent_tasks')
    .find({ userId: jwtFake.USER_A_ID, workflowRunId: String(runId), title: 'Step two', status: 'completed' })
    .toArray()
  assert.ok(stepTwoDone.length >= 1, 'the pending step was not re-executed to completion')
  assert.ok(stepTwoDone[0].output, 're-executed task has no output')
})

test('approvals: a stale pending approval expires on read and fails its run', async () => {
  const db = dbFake.__db
  const runId = await seedPausedRun()
  // Pre-AF-003 row: no expiresAt, created 8 days ago (TTL is 7 days).
  const approvalId = await seedApproval(runId, {
    createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
  })
  jwtFake.__setToken('tok-user-a')
  const res = await approvals.handle(
    req('http://localhost:3000/api/approvals'),
    'GET',
    [],
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  const listed = body.find((a) => String(a._id) === String(approvalId))
  assert.ok(listed, 'expired approval is missing from the list')
  assert.strictEqual(listed.status, 'expired')
  const run = await db.collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(run.status, 'failed')
  const events = await db
    .collection('execution_events')
    .find({ workflowRunId: String(runId), type: 'run.failed' })
    .toArray()
  assert.ok(
    events.some((e) => typeof e.payload?.reason === 'string' && e.payload.reason.includes('expired')),
    'no run.failed event explains the expiry',
  )
})

test('approvals: deciding an expired approval 404s', async () => {
  const runId = await seedPausedRun()
  const approvalId = await seedApproval(runId, {
    createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
  })
  jwtFake.__setToken('tok-user-a')
  const res = await approvals.handle(
    req(`http://localhost:3000/api/approvals/${approvalId}/approve`, {
      body: { response: 'too late' },
    }),
    'POST',
    [String(approvalId), 'approve'],
  )
  assert.strictEqual(res.status, 404)
  const approval = await dbFake.__db.collection('approval_requests').findOne({ _id: approvalId })
  assert.strictEqual(approval.status, 'expired')
  const run = await dbFake.__db.collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(run.status, 'failed')
})

test('approvals: a parallel run whose agent requires approval fails fast', async () => {
  const db = dbFake.__db
  llmFake.__setText(EVAL_JSON)
  jwtFake.__setToken('tok-user-a')
  const agentId = new ObjectId()
  const graph = {
    nodes: [
      { id: 'n1', name: 'Step one', type: 'llm', description: 'first step' },
      { id: 'n2', name: 'Step two', type: 'llm', description: 'second step' },
    ],
    edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
  }
  await db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Gated worker',
    role: 'researcher',
    workflow: graph,
    status: 'active',
    humanApprovalRequired: true,
    createdAt: new Date(),
  })
  let error = null
  try {
    await orchestrate({
      agentId: agentId.toHexString(),
      input: 'run in parallel',
      userId: jwtFake.USER_A_ID,
      mode: 'parallel',
    })
  } catch (e) {
    error = e
  }
  assert.ok(error, 'parallel run with an approval-required agent did not fail')
  assert.ok(
    /only supported in sequential mode/.test(error.message),
    `wrong error: ${error.message}`,
  )
  const run = await db
    .collection('workflow_runs')
    .find({ userId: jwtFake.USER_A_ID, agentId: agentId.toHexString() })
    .toArray()
  assert.ok(run.length >= 1, 'no run row was recorded for the blocked run')
  assert.strictEqual(run[run.length - 1].status, 'failed')
  const blocked = run[run.length - 1]
  assert.ok(
    blocked.output && typeof blocked.output.error === 'string' && blocked.output.error.includes('sequential'),
    `blocked run carries no clear reason: ${JSON.stringify(blocked.output)}`,
  )
})
