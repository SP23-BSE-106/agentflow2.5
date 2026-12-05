/**
 * Item executor (n8n §4/§6/§7 of the feature map).
 *
 * Runs a workflow graph item-by-item: every node receives an array of
 * `WorkflowItem`s and returns an array of items, with `pairedItem`
 * lineage carried through. This is the n8n-shaped execution path; the
 * existing string executor (`executeWorkflow`, used by legacy
 * `/api/execute` runs) is untouched.
 *
 * ONE-ENGINE RULE: legacy node types (`trigger`, `llm`, `rag`, `api`,
 * `condition`, `output`) run by delegating to the existing single
 * dispatcher `runWorkflowNode` (`src/lib/workflow/nodeRunner.ts`),
 * converting the running item's `json` to/from the string state. New
 * n8n node types (`set`, `code`, `if`, `switch`, `merge`,
 * `splitInBatches`, `wait`, `executeWorkflow`, `errorTrigger`,
 * `formTrigger`, `respondToWebhook`, `http`, `webhook`, `schedule`,
 * `manual`, `manualTrigger`, `executeWorkflowTrigger`, `ask`) execute
 * natively in the executors under `src/lib/nodes/executors/` — 'ask'
 * through its native executor there (`executors/ask.ts`), which calls
 * the same `runWorkflowNode` the old delegation called, with the same
 * arguments, so the behaviour is identical and the dispatch table is
 * the single place a type resolves to an executor.
 *
 * Behaviour:
 * - Pinning: `graph.pinData[nodeId]` is used instead of executing the node.
 * - Version: nodes carry `version` (from `defaultVersion` at creation);
 *   new node types only ship version 1 in this pass — any other version
 *   fails honestly instead of running the wrong behaviour.
 * - `$vars`: `graph.variables` merged with `ctx.vars`, resolved into
 *   `{{ }}` templates in node config by the executors, per item.
 * - Error handling: per-node `config.onError` (`continueErrorOutput` |
 *   `continueRegularOutput` | `stop`, default `stop`),
 *   `config.maxTries` (default 1), `config.waitBetweenTries` (ms, default 0).
 * - Wait: a Wait node persists the run in `waiting_executions` and the
 *   run returns status `waiting`; resume via
 *   `POST /api/executions/[id]/resume`.
 * - Error workflows: an unhandled error runs `graph.errorWorkflowId`
 *   with one error item (best effort; its failure never replaces the
 *   original error).
 * - Statuses: the run is recorded in `workflow_runs` as
 *   running → success | error | waiting, and stale runs are marked
 *   crashed at run start (`markStaleRunsCrashed`).
 * - Split In Batches: after each batch's downstream wave finishes, the
 *   downstream subgraph re-runs with the next batch (bounded to 100
 *   passes). A downstream join with a parent outside the loop cannot be
 *   re-run honestly and fails the run instead of silently dropping data.
 *
 * The executor never executes user text as code. `{{ }}` expressions are
 * evaluated by the sandboxed engine in `src/lib/expression/engine.ts`
 * (one engine for every `{{ }}` template in the app); Code nodes run in
 * a `node:vm` context (see `executors/code.ts`).
 */

import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import type { Agent } from '@/lib/mongo/agent'
import { runWorkflow } from '@/lib/workflow/runWorkflow'
import { checkAgentCallAllowed, type AgentCallContext, type AskedAgent } from '@/lib/workflow/agentCall'
import { runWorkflowNode } from '@/lib/workflow/nodeRunner'
import { chooseBranchEdge } from '@/lib/workflow/branching'
import type { AgentKey, InferenceFailure } from '@/lib/llm'
import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from '@/lib/mongo/workflow'
import {
  itemFromJson,
  itemFromText,
  itemsToText,
  type WorkflowItem,
} from '@/lib/nodes/items'
import { executeSetNode } from '@/lib/nodes/executors/set'
import { scrubPlainAnswer } from '@/lib/workflow/plainAnswer'
import { executeCodeNode } from '@/lib/nodes/executors/code'
import { executeIfNode } from '@/lib/nodes/executors/if'
import { executeSwitchNode } from '@/lib/nodes/executors/switch'
import { executeMergeNode } from '@/lib/nodes/executors/merge'
import { executeSplitInBatchesNode } from '@/lib/nodes/executors/splitInBatches'
import { executeWaitNode } from '@/lib/nodes/executors/wait'
import { executeExecuteWorkflowNode } from '@/lib/nodes/executors/executeWorkflow'
import { executeRespondToWebhookNode } from '@/lib/nodes/executors/respondToWebhook'
import { executeHttpNode } from '@/lib/nodes/executors/http'
import {
  executeErrorTriggerNode,
  executeFormTriggerNode,
  executeManualNode,
  executeScheduleNode,
  executeWebhookNode,
} from '@/lib/nodes/executors/triggers'
import { executeAskNode } from '@/lib/nodes/executors/ask'
import { executeGmailNode } from '@/lib/nodes/executors/gmail'
import { executeSheetsNode } from '@/lib/nodes/executors/sheets'
import { executeDriveNode } from '@/lib/nodes/executors/drive'
import { executeSlackNode } from '@/lib/nodes/executors/slack'
// MERGE-5 (AF-021): Tier-1 integration executors — thin wrappers over
// the generic integration executor (see executors/<provider>.ts).
import { executeGithubNode } from '@/lib/nodes/executors/github'
import { executeNotionNode } from '@/lib/nodes/executors/notion'
import { executeAirtableNode } from '@/lib/nodes/executors/airtable'
import { executeDiscordNode } from '@/lib/nodes/executors/discord'
import { executeTelegramNode } from '@/lib/nodes/executors/telegram'
import { executeTrelloNode } from '@/lib/nodes/executors/trello'
import { executeAsanaNode } from '@/lib/nodes/executors/asana'
import { executeHubspotNode } from '@/lib/nodes/executors/hubspot'
// MERGE-5 (AF-021): Tier-2 dynamic wiring — every adapter in the
// registry gets an executor from the generic factory (see below).
import { makeIntegrationExecutor } from '@/lib/nodes/adapters/integration'
import { listIntegrations } from '@/lib/integrations/registry'
import type { ExecutorContext, ExecutorResult, NodeExecutor } from '@/lib/nodes/executors/context'
import { markStaleRunsCrashed } from '@/lib/execution/statuses'
import { collectStepWarnings } from '@/lib/workflow/executor'
import { toStoredSteps } from '@/lib/mongo/workflowRun'
import { saveWaitingExecution } from '@/lib/execution/waitStore'
import { dispatchErrorWorkflow } from '@/lib/execution/errorWorkflow'
import { sleep } from '@/lib/sleep'

export type NodeItemResult = {
  nodeId: string
  name: string
  type: string
  ok: boolean
  durationMs: number
  items: WorkflowItem[]
  error?: string
  /**
   * Honest outcome for the stored step (agent-identity A4(c)): 'skipped'
   * when a node did nothing on purpose (RAG with no documents in the
   * base). Absent means the status derives from `ok` as before.
   */
  status?: 'ok' | 'failed' | 'skipped'
  /** The dispatcher's short summary for this node (B-M4) — e.g. an LLM
   * node that answered after failover names the answering key and the
   * key that failed before it. The run's trace mapping reads this. */
  summary?: string
  /** Per-attempt records (B-M4): the dispatcher's InferenceFailure
   * entries — provider + model + source + last-4 + status for every key
   * the node tried. Last-4 only, never key material. Typed as the
   * shared InferenceFailure (not a structural copy) so the run's trace
   * mapping can carry these into TraceStep without a cast. */
  failures?: InferenceFailure[]
  /**
   * Agent-to-agent (Job 3, Phase 1 — coordinator interface I3): the
   * agent an executeWorkflow step asked, with B's name and the child
   * run id. Present only when the step ran agent B (and the child run
   * id is known).
   */
  askedAgent?: AskedAgent
}

export type ItemRunResult = {
  output: WorkflowItem[]
  nodeResults: NodeItemResult[]
  status: 'success' | 'error' | 'waiting'
  /** Grounded sources from RAG nodes (legacy delegation), as the string
   * executor collects them. Empty when no RAG node retrieved anything. */
  sources: Array<{ text: string; similarity: number }>
  /**
   * Plain-words notes for failed/skipped steps on an otherwise
   * successful run (agent-identity A4(b) partial success). Present only
   * when non-empty.
   */
  warnings?: string[]
}

export type ItemRunResume = {
  /** The waiting execution id to resume. */
  executionId: string
  /** The Wait node the run paused at. */
  nodeId: string
  /** Items the Wait node received (resume with these, or with `items` below). */
  items: WorkflowItem[]
  /** Node results recorded before the pause. */
  nodeResults: NodeItemResult[]
  /** Items to resume with instead of the paused items, when supplied. */
  resumeItems?: WorkflowItem[]
}

export type ItemRunContext = {
  userId: string
  agentId?: string
  workflowId?: string
  /** The agent's decrypted API key, tried before env keys by legacy LLM
   * nodes — the same key the string executor threads through. */
  agentKey?: AgentKey
  /**
   * Ordered candidate keys for this run (B-M1, resolved once per run by
   * the run-key helper): caller BYOK > agent-saved > stored-for-provider
   * > other stored in preset order. Wins over `agentKey` when non-empty.
   * Wired at the merge from runWorkflow/resume, which pass the list +
   * the shared dead-key set; a run that passes only `agentKey` behaves
   * exactly as before.
   */
  agentKeys?: AgentKey[]
  /**
   * Run-scoped dead-key set (B-M5, D-F4), keyed by provider + ':' + last
   * 4 (see deadKeyId in llm.ts). The SAME Set object must be shared by
   * every node in the run: 401/402 candidates are added during the walk
   * and skipped at later nodes, and a `maxTries` re-walk re-runs the node
   * with the set intact — never a fresh set per attempt (no double-walk
   * of the same dead-key failures). In-memory only, never persisted.
   */
  deadKeys?: Set<string>
  /** The agent running this graph (O4(a) repair, Lane R): the live
   * /api/execute route loads the agent and passes it here, so legacy
   * LLM nodes see the agent-level `model` fallback in runWorkflowNode
   * (node pin first, `agent.model` second). Carries the model only —
   * keys still resolve through `agentKey` above, never through this. */
  agent?: Agent | null
  /** Retrieval depth for legacy RAG nodes (default 3, as elsewhere). */
  topK?: number
  /**
   * Agent-identity A3: true when this is a first-message run. Consumed
   * by the first legacy LLM node only — later LLM nodes never repeat
   * the introduction. Other node types ignore it.
   */
  greet?: boolean
  vars?: Record<string, unknown>
  credentials?: Map<string, Record<string, unknown>>
  /** Live per-step stream (G6a): fires once per node result, after the
   * node settles — the runWorkflow stream maps it to a step-done /
   * step-failed event. */
  onNodeDone?: (r: NodeItemResult) => void
  /** Live per-step stream (G6a): fires once per node, just before it
   * executes — the matching onNodeDone call resolves it. Nodes settled
   * without running (no items from their parents) never fire it. */
  onNodeStart?: (node: { nodeId: string; name: string; type: string }) => void
  /** Resume a paused run (used by the resume route). */
  resume?: ItemRunResume
  /** Sub-workflow runner seam; defaults to the real `runWorkflow`. */
  runSubWorkflow?: (workflowId: string, inputItems: WorkflowItem[]) => Promise<WorkflowItem[]>
  /**
   * Agent-to-agent (Job 3, Phase 1 — coordinator interface I2/I4):
   * the nested-call context this run arrived with. Absent = a
   * top-level run (depth 0). runWorkflow threads its own context in
   * here (Lane B); the default sub-workflow runner below reads it to
   * enforce the depth cap and to thread depth+1 into the child call.
   * Every other node type ignores it.
   */
  agentCall?: AgentCallContext
  /**
   * Agent-to-agent (Job 3, Phase 1 — G1): caller-supplied run id.
   * runWorkflow passes its pre-generated row id here, so the row
   * executeWorkflowItems inserts carries that id (and the run's
   * parentRunId linkage lines up). Absent = mint one, as before.
   */
  executionId?: string
  /** Error-workflow dispatch seam; defaults to the real dispatcher. */
  dispatchErrorWorkflow?: (dispatch: {
    userId: string
    errorWorkflowId: string
    error: string
    workflowId?: string
    workflowName?: string
    executionId?: string
  }) => Promise<{ ok: boolean; message: string }>
}

const LEGACY_TYPES = new Set(['trigger', 'llm', 'rag', 'api', 'condition', 'output'])

const TRIGGER_TYPES = new Set([
  'trigger',
  'webhook',
  'manual',
  'manualTrigger',
  'executeWorkflowTrigger',
  'schedule',
  'formTrigger',
  'errorTrigger',
])

const NEW_EXECUTORS: Record<string, NodeExecutor> = {
  set: executeSetNode,
  code: executeCodeNode,
  if: executeIfNode,
  switch: executeSwitchNode,
  merge: executeMergeNode,
  splitInBatches: executeSplitInBatchesNode,
  wait: executeWaitNode,
  executeWorkflow: executeExecuteWorkflowNode,
  respondToWebhook: executeRespondToWebhookNode,
  http: executeHttpNode,
  // Canonical name is 'httpRequest' (registry/builder: descriptions/core.ts);
  // 'http' is its alias for workflows saved under that name (NodeType union,
  // registry alias). Both keys run the same executor, so a workflow saved
  // under either spelling executes — the registry alias is what routes an
  // 'http'-only graph here instead of the string executor.
  httpRequest: executeHttpNode,
  webhook: executeWebhookNode,
  manual: executeManualNode,
  // AF-005 (M1): the registry spellings of the manual entry trigger.
  // 'manualTrigger' is canonical; 'manual' is the spelling saved
  // workflows carry (registry alias, NodeType union). All three are
  // entry triggers whose only runtime behaviour is the same
  // pass-through — a manual start hands the run its seed items, a
  // sub-workflow start hands it the caller's items. 'executeWorkflowTrigger'
  // aliases the manual executor (Lane E M11 contract in tests/phase0).
  manualTrigger: executeManualNode,
  executeWorkflowTrigger: executeManualNode,
  schedule: executeScheduleNode,
  formTrigger: executeFormTriggerNode,
  errorTrigger: executeErrorTriggerNode,
  // AF-005 (M4/005-i): 'ask' is a native executor now (executors/ask.ts),
  // no longer a legacy delegation — it calls the same runWorkflowNode
  // the delegation called, with the same arguments.
  ask: executeAskNode,
  // MERGE-2 (AF-011/012): integration nodes. Each is a thin wrapper over
  // the generic integration executor (credential resolution, operation
  // validation, SDK call). Until this wiring landed, a graph containing
  // one of these types failed at dispatch with an unknown-type error.
  gmail: executeGmailNode,
  googleSheets: executeSheetsNode,
  googleDrive: executeDriveNode,
  slack: executeSlackNode,
  // MERGE-5 (AF-021): Tier-1 integration nodes, same pattern as above.
  github: executeGithubNode,
  notion: executeNotionNode,
  airtable: executeAirtableNode,
  discord: executeDiscordNode,
  telegram: executeTelegramNode,
  trello: executeTrelloNode,
  asana: executeAsanaNode,
  hubspot: executeHubspotNode,
}

// MERGE-5 (AF-021): Tier-2 integration nodes. Every adapter in the
// registry gets an executor built by the generic factory; the explicit
// entries above stay authoritative and are never overwritten here.
// This runs at module load, after the integrations barrel has
// registered every adapter (imported transitively through the executor
// files above), so the registry is fully populated at this point.
for (const adapter of listIntegrations()) {
  if (!NEW_EXECUTORS[adapter.id]) {
    NEW_EXECUTORS[adapter.id] = makeIntegrationExecutor(adapter.id)
  }
}

const MAX_JOBS = 10_000
const MAX_LOOP_PASSES = 100

function nodeConfig(node: WorkflowNode): Record<string, unknown> {
  return (node.config ?? {}) as Record<string, unknown>
}

function errorItems(items: WorkflowItem[], message: string, nodeName: string): WorkflowItem[] {
  if (items.length === 0) {
    return [itemFromJson({ error: message }, 0)]
  }
  return items.map((item, index) => ({
    ...item,
    error: { message, node: nodeName },
    pairedItem: item.pairedItem ?? index,
  }))
}

type Job = {
  nodeId: string
  items: WorkflowItem[]
  sourceId: string | null
  outputName: string | null
  /** True when this job only settles a parent (no items from it). */
  settledOnly?: boolean
  /** True for a Split In Batches reseed: bypass the join barrier. */
  reseed?: boolean
}

export async function executeWorkflowItems(
  graph: WorkflowGraph,
  inputItems: WorkflowItem[],
  ctx: ItemRunContext,
): Promise<ItemRunResult> {
  // Crash recovery at run start: runs left `new`/`running` by a dead
  // process are marked `crashed`. Best effort — never fatal to this run.
  try {
    await markStaleRunsCrashed(undefined, { userId: ctx.userId })
  } catch {
    // Ignore: stale-marking must never stop a run from starting.
  }

  const executionId = ctx.executionId ?? ctx.resume?.executionId ?? new ObjectId().toHexString()
  const nodes = graph?.nodes ?? []
  const edges = graph?.edges ?? []
  const vars = { ...(graph.variables ?? {}), ...(ctx.vars ?? {}) }
  const nodeResults: NodeItemResult[] = []
  const sources: Array<{ text: string; similarity: number }> = []
  // Live map of prior node outputs, shared with executors so `$node`
  // references resolve against nodes that already ran.
  const nodeOutputs: Record<string, { json: Record<string, unknown> }> = {}
  const startedAt = Date.now()

  // Run-step-summary (Lane A, S1+S4): the run's key values, used ONLY to
  // scrub step text before it is stored — never stored themselves.
  const runSecrets = [...(ctx.agentKeys ?? []).map((k) => k.key), ctx.agentKey?.key]

  // Record the run so the executions list and crash recovery can see it.
  try {
    const db = await getDb()
    if (ctx.resume) {
      await db.collection('workflow_runs').updateOne(
        { _id: new ObjectId(executionId) },
        { $set: { status: 'running' }, $unset: { finishedAt: '' } },
      )
    } else {
      await db.collection('workflow_runs').insertOne({
        _id: new ObjectId(executionId),
        userId: ctx.userId,
        agentId: ctx.agentId,
        workflowId: ctx.workflowId,
        // Agent-to-agent (G1): this run's own parent link — the asking
        // run's id, carried on the incoming agentCall.
        ...(ctx.agentCall?.parentRunId ? { parentRunId: ctx.agentCall.parentRunId.trim().slice(0, 120) } : {}),
        status: 'running',
        input: itemsToText(inputItems).slice(0, 2000),
        // Run-step-summary (Lane A): no step has run yet — the list is
        // filled in by finishRun below.
        steps: [],
        createdAt: new Date(),
      })
    }
  } catch {
    // Recording must never stop a run.
  }

  const finishRun = async (status: 'success' | 'error' | 'waiting', output: WorkflowItem[]) => {
    try {
      const db = await getDb()
      await db.collection('workflow_runs').updateOne(
        { _id: new ObjectId(executionId) },
        {
          $set: {
            status,
            output: itemsToText(output).slice(0, 4000),
            durationMs: Date.now() - startedAt,
            finishedAt: new Date(),
            // Run-step-summary (Lane A, S1+S4): one stored step per
            // executed node, in order — the same fallback as
            // runWorkflow's trace mapping (node summary, else its
            // error, else its first-item output text), trimmed to 500
            // chars each, scrubbed against the run's keys, capped at
            // 200 steps. Node `items` are never stored (they can carry
            // arbitrary payloads). On resume this overwrites the
            // paused set with the full list (prior + new nodes).
            steps: toStoredSteps(
              nodeResults.map((step) => ({
                nodeId: step.nodeId,
                name: step.name,
                type: step.type,
                ok: step.ok,
                durationMs: step.durationMs,
                summary: step.summary ?? step.error ?? itemsToText(step.items).slice(0, 500),
                ...(step.error ? { error: step.error } : {}),
                ...(step.status ? { status: step.status } : {}),
                ...(step.failures ? { failures: step.failures } : {}),
                // Agent-to-agent (Job 3, Phase 1, A4 — Lane D gate fix):
                // the asked-agent link rides the stored steps the same
                // way it rides the trace (runWorkflow's item-branch
                // mapping spreads step.askedAgent). Without this line
                // the live trace names B but the stored row does not,
                // so the runs API and the analytics link never see it.
                ...(step.askedAgent ? { askedAgent: step.askedAgent } : {}),
              })),
              runSecrets,
            ),
          },
        },
      )
    } catch {
      // Ignore.
    }
  }

  if (nodes.length === 0) {
    await finishRun('success', inputItems)
    return { output: inputItems, nodeResults, status: 'success', sources }
  }

  const byId = new Map(nodes.map((node) => [node.id, node]))
  const outgoing = new Map<string, WorkflowEdge[]>()
  const parents = new Map<string, Set<string>>()
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue
    const list = outgoing.get(edge.source) ?? []
    list.push(edge)
    outgoing.set(edge.source, list)
    const set = parents.get(edge.target) ?? new Set<string>()
    set.add(edge.source)
    parents.set(edge.target, set)
  }

  const queue: Job[] = []
  const completed = new Set<string>()
  const settled = new Set<string>()
  const arrived = new Map<string, Map<string, WorkflowItem[]>>()
  const arrivedSources = new Map<string, Set<string>>()
  const takenEdges = new Set<string>()
  const pendingLoops: Array<{ nodeId: string; items: WorkflowItem[] }> = []
  const loopPasses = new Map<string, number>()
  const terminalOutput: WorkflowItem[] = []
  let jobsProcessed = 0
  let runStatus: ItemRunResult['status'] = 'success'
  let stopped = false
  // Agent-identity A3: the greeting instruction goes to the FIRST legacy
  // LLM node call of the run only. Consumed in runNodeOnce below.
  let greetRemaining = ctx.greet ?? false

  const notifyChildrenSettled = (nodeId: string) => {
    for (const edge of outgoing.get(nodeId) ?? []) {
      queue.push({ nodeId: edge.target, items: [], sourceId: nodeId, outputName: null, settledOnly: true })
    }
  }

  const markSettled = (nodeId: string) => {
    if (settled.has(nodeId)) return
    settled.add(nodeId)
    completed.add(nodeId)
    notifyChildrenSettled(nodeId)
  }

  /** Nodes that can no longer be reached, given the edges actually taken. */
  const settleUnreachable = () => {
    const reachable = new Set<string>()
    const entryIds = nodes
      .filter((n) => TRIGGER_TYPES.has(n.type) || !(parents.get(n.id)?.size ?? 0))
      .map((n) => n.id)
    const walk: string[] = entryIds.length > 0 ? entryIds : [nodes[0].id]
    while (walk.length > 0) {
      const id = walk.shift()!
      if (reachable.has(id)) continue
      reachable.add(id)
      for (const edge of outgoing.get(id) ?? []) {
        // A branching node that ran only follows its taken edges.
        if (completed.has(edge.source) && !takenEdges.has(edge.id)) continue
        if (!reachable.has(edge.target)) walk.push(edge.target)
      }
    }
    for (const node of nodes) {
      if (!reachable.has(node.id) && !settled.has(node.id) && !completed.has(node.id)) {
        markSettled(node.id)
      }
    }
  }

  /** Nodes reachable downstream of `nodeId` (excluding `nodeId` itself). */
  const downstreamOf = (nodeId: string): Set<string> => {
    const found = new Set<string>()
    const walk = [...(outgoing.get(nodeId) ?? []).map((edge) => edge.target)]
    while (walk.length > 0) {
      const id = walk.shift()!
      if (found.has(id)) continue
      found.add(id)
      for (const edge of outgoing.get(id) ?? []) {
        if (!found.has(edge.target)) walk.push(edge.target)
      }
    }
    return found
  }

  const seedItems = (items: WorkflowItem[]): WorkflowItem[] =>
    items.length > 0 ? items : [itemFromJson({})]

  // ── Resume: prior nodes are done; continue after the Wait node. ────
  const resume = ctx.resume
  if (resume) {
    for (const prior of resume.nodeResults) {
      nodeResults.push(prior)
      completed.add(prior.nodeId)
      settled.add(prior.nodeId)
      if (prior.items.length > 0) {
        nodeOutputs[prior.name] = { json: prior.items[0].json }
      }
    }
    const waitNode = byId.get(resume.nodeId)
    const resumeItems = seedItems(resume.resumeItems ?? resume.items)
    if (waitNode) {
      completed.add(waitNode.id)
      settled.add(waitNode.id)
      nodeOutputs[waitNode.name] = { json: resumeItems[0].json }
      for (const edge of outgoing.get(waitNode.id) ?? []) {
        takenEdges.add(edge.id)
        queue.push({ nodeId: edge.target, items: resumeItems, sourceId: waitNode.id, outputName: null })
      }
      // Parents of downstream nodes that already ran must not block the
      // join barrier: settle them (they send no further items).
      for (const node of nodes) {
        if (!completed.has(node.id)) continue
        for (const edge of outgoing.get(node.id) ?? []) {
          if (!arrivedSources.get(edge.target)?.has(node.id)) {
            queue.push({ nodeId: edge.target, items: [], sourceId: node.id, outputName: null, settledOnly: true })
          }
        }
      }
    }
  } else {
    const entries = nodes.filter(
      (node) => TRIGGER_TYPES.has(node.type) || !(parents.get(node.id)?.size ?? 0),
    )
    const seeds = entries.length > 0 ? entries : [nodes[0]]
    for (const node of seeds) {
      queue.push({ nodeId: node.id, items: seedItems(inputItems), sourceId: null, outputName: null })
    }
  }

  const defaultSubWorkflowRunner = async (
    workflowId: string,
    items: WorkflowItem[],
  ): Promise<WorkflowItem[]> => {
    // Agent-to-agent (Job 3, Phase 1, A5): the depth cap + self-call
    // refusal are enforced HERE, before runWorkflow is called — the
    // same guard as the legacy path, so both paths refuse identically.
    // The caller is this run's agent (ctx.agentId, else the workflow
    // id, which runWorkflow sets to the same agent). No caller key is
    // passed: B resolves its own chain inside runWorkflow (D2).
    const callerAgentId = ctx.agentId ?? ctx.workflowId ?? ''
    const depth = ctx.agentCall?.depth ?? 0
    const allowed = checkAgentCallAllowed(callerAgentId, workflowId, depth)
    if (!allowed.ok) {
      throw new Error(allowed.error)
    }
    const db = await getDb()
    const result = await runWorkflow({
      db,
      userId: ctx.userId,
      agentId: workflowId,
      input: itemsToText(items),
      // The child's parentRunId is this run's row id (executionId) —
      // never the incoming value, which names this run's own parent.
      // No caller key is passed: B resolves its own chain (D2).
      agentCall: { depth: depth + 1, parentRunId: executionId },
    })
    // Recorded even when B's run failed, so the failed step still links
    // the child run.
    const runId = result.runId ?? ''
    if (runId) {
      lastAskedAgent = { agentId: workflowId, agentName: result.agentName, runId }
    }
    if (!result.ok) {
      throw new Error(`${result.agentName} could not answer: ${result.error ?? 'Sub-workflow run failed.'}`)
    }
    return [itemFromText(result.output)]
  }

  /**
   * Per-attempt records from the most recent legacy-node delegation
   * (B-M4). runNodeOnce throws on a failed node, so the dispatcher's
   * `failures` ride here into the node result built after the attempt
   * loop. Only read for legacy nodes — other executors never set it.
   * `lastLegacySummary` carries the dispatcher's summary the same way
   * (it names a failover success, which the items alone cannot show).
   */
  let lastLegacyFailures: NodeItemResult['failures']
  let lastLegacySummary: string | undefined
  let lastLegacyStatus: NodeItemResult['status']
  /**
   * Agent-to-agent (Job 3, Phase 1, I3): the agent the most recent
   * default-sub-workflow call asked, set by defaultSubWorkflowRunner
   * (even when B's run failed, so the failed step still links the
   * child run). Read into the executeWorkflow node's result below,
   * exactly like the lastLegacy* slots — never set for other nodes,
   * reset per node beside them so a stale value cannot leak across.
   */
  let lastAskedAgent: AskedAgent | undefined

  const runNodeOnce = async (
    node: WorkflowNode,
    items: WorkflowItem[],
    inputGroups?: Map<string, WorkflowItem[]>,
  ): Promise<ExecutorResult> => {
    const version = node.version ?? 1
    if (LEGACY_TYPES.has(node.type)) {
      const state = itemsToText(items)
      // Agent-identity A3: consume the greeting flag on the first LLM
      // node (attempts of that same node re-run without it — the
      // instruction was already sent on the first attempt).
      const useGreet = node.type === 'llm' && greetRemaining
      if (node.type === 'llm') greetRemaining = false
      const result = await runWorkflowNode({
        node,
        userId: ctx.userId,
        input: state,
        originalInput: state,
        agent: ctx.agent,
        agentKey: ctx.agentKey,
        // B-M1/B-M5: the run's candidate list + shared dead-key set ride
        // into the dispatcher, so an LLM/Ask node fails over inside one
        // attempt instead of dying on its first key.
        agentKeys: ctx.agentKeys,
        deadKeys: ctx.deadKeys,
        topK: ctx.topK,
        greet: useGreet,
        // Builder runs own their executionId — pass it as the workflow
        // run id so an 'ask' node can record its question + reply.
        // Other legacy node types ignore it.
        workflowRunId: executionId,
      })
      // B-M4: the dispatcher's per-attempt records survive the throw
      // below (runNodeOnce throws on !ok) via this closure slot, so the
      // node result below can carry them into the trace.
      lastLegacyFailures = result.failures
      lastLegacySummary = result.summary
      lastLegacyStatus = result.status
      if (!result.ok) {
        throw new Error(result.error ?? result.summary)
      }
      // A RAG node's grounded sources ride along, exactly as the string
      // executor collects them, so the caller can report grounding.
      if (result.sources) sources.push(...result.sources)
      // A Condition node's verdict is control flow, not data: downstream
      // keeps the original items, and the edge label picks the branch.
      if (node.type === 'condition') {
        const verdict = result.state === 'true'
        return {
          items,
          outputs: { [verdict ? 'true' : 'false']: items, [verdict ? 'false' : 'true']: [] },
        }
      }
      const trimmed = result.state.trim()
      let outItems: WorkflowItem[]
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>
          outItems = [itemFromJson(parsed, 0)]
        } catch {
          outItems = [itemFromText(result.state)]
        }
      } else {
        outItems = [itemFromText(result.state)]
      }
      return { items: outItems }
    }

    if (version !== 1) {
      throw new Error(
        `Node type "${node.type}" version ${version} is not supported (this build ships version 1).`,
      )
    }
    const executor = NEW_EXECUTORS[node.type]
    if (!executor) {
      throw new Error(`Node type "${node.type}" is not supported by the item executor.`)
    }
    const executorCtx: ExecutorContext = {
      userId: ctx.userId,
      workflowId: ctx.workflowId,
      vars,
      credentials: ctx.credentials,
      nodeOutputs,
      runSubWorkflow: ctx.runSubWorkflow ?? defaultSubWorkflowRunner,
      // AF-005 (M4): the run-key context rides into executors that need
      // it — today only 'ask' (it delegates to runWorkflowNode, which
      // needs the key chain and the run id). Every other executor
      // ignores these fields.
      agent: ctx.agent,
      agentKey: ctx.agentKey,
      agentKeys: ctx.agentKeys,
      deadKeys: ctx.deadKeys,
      executionId,
    }
    if (node.type === 'merge' && inputGroups) {
      ;(executorCtx as ExecutorContext & { inputGroups?: Map<string, WorkflowItem[]> }).inputGroups =
        inputGroups
    }
    return executor({ node, config: nodeConfig(node), items, ctx: executorCtx })
  }

  const routeOutputs = (node: WorkflowNode, outputs: Record<string, WorkflowItem[]>) => {
    const edges = outgoing.get(node.id) ?? []
    // A Condition — or a registry `if` — node emits { true: items, false: [] }
    // (or the reverse), so the taken branch is decided by the one shared
    // rule in branching.ts — never by the generic label routing below, which
    // would follow every unlabeled edge and run both branches. The `if`
    // executor returns the same { true, false } outputs as the Condition
    // delegation above, so it takes the same branch here (O2 repair,
    // Lane R: before this, an unlabeled `if` fanned true items out to
    // BOTH successors and ran NOTHING on false).
    if ((node.type === 'condition' || node.type === 'if') && 'true' in outputs && 'false' in outputs) {
      const verdict = (outputs['true']?.length ?? 0) > 0
      const chosen = chooseBranchEdge(edges, verdict)
      if (chosen) {
        const outputName = verdict ? 'true' : 'false'
        takenEdges.add(chosen.id)
        queue.push({
          nodeId: chosen.target,
          items: outputs[outputName] ?? [],
          sourceId: node.id,
          outputName,
        })
      }
      return
    }
    const outputNames = Object.keys(outputs)
    for (const edge of edges) {
      const label = String(edge.label ?? '').trim().toLowerCase()
      let outputName: string | null = null
      if (!label || label === 'main') {
        outputName = outputNames.includes('main') ? 'main' : outputNames[0]
      } else if (outputNames.includes(label)) {
        outputName = label
      } else if (outputNames.includes(edge.label ?? '')) {
        outputName = edge.label as string
      } else {
        // No matching named output: this edge belongs to another branch.
        continue
      }
      takenEdges.add(edge.id)
      queue.push({
        nodeId: edge.target,
        items: outputs[outputName] ?? [],
        sourceId: node.id,
        outputName,
      })
    }
  }

  while ((queue.length > 0 || pendingLoops.length > 0) && !stopped) {
    // A batch wave finished: re-run the split node's downstream subgraph
    // with the next batch.
    if (queue.length === 0 && pendingLoops.length > 0) {
      const pending = pendingLoops.shift()!
      const downstream = downstreamOf(pending.nodeId)
      const reset = new Set([pending.nodeId, ...downstream])
      for (const id of reset) {
        completed.delete(id)
        settled.delete(id)
        arrived.delete(id)
        arrivedSources.delete(id)
      }
      queue.push({ nodeId: pending.nodeId, items: seedItems(pending.items), sourceId: null, outputName: null, reseed: true })
      continue
    }
    if (++jobsProcessed > MAX_JOBS) {
      runStatus = 'error'
      break
    }
    const job = queue.shift()!
    const node = byId.get(job.nodeId)
    if (!node) continue
    if (completed.has(job.nodeId)) continue

    // Accumulate inputs; a node with several parents runs once every
    // parent has delivered (items) or settled (nothing more coming).
    // A Split In Batches reseed bypasses the barrier: its parents
    // already delivered in an earlier pass.
    const nodeParents = parents.get(job.nodeId) ?? new Set<string>()
    if (job.sourceId) {
      const bySource = arrived.get(job.nodeId) ?? new Map<string, WorkflowItem[]>()
      bySource.set(job.sourceId, job.items)
      arrived.set(job.nodeId, bySource)
      const sources = arrivedSources.get(job.nodeId) ?? new Set<string>()
      sources.add(job.sourceId)
      arrivedSources.set(job.nodeId, sources)
    }
    if (!job.reseed) {
      const allParentsAccounted = [...nodeParents].every((parentId) =>
        arrivedSources.get(job.nodeId)?.has(parentId),
      )
      if (nodeParents.size > 0 && !allParentsAccounted) continue
    }

    const inputGroups = job.reseed ? undefined : arrived.get(job.nodeId)
    const mergedInput: WorkflowItem[] =
      inputGroups && inputGroups.size > 0 ? [...inputGroups.values()].flat() : seedItems(job.items)

    // A node whose parents all settled without sending it any items has
    // nothing to work on — settle it without running, so its children
    // are not left waiting.
    if (nodeParents.size > 0 && mergedInput.length === 0) {
      markSettled(node.id)
      settleUnreachable()
      continue
    }

    // ── Pinning: frozen output instead of executing the node. ────────
    const pinned = graph.pinData?.[node.id]
    const started = Date.now()
    // Live per-step stream (G6a): the node starts now — the matching
    // onNodeDone call below resolves it.
    ctx.onNodeStart?.({ nodeId: node.id, name: node.name, type: node.type })
    let result: ExecutorResult
    let nodeError: string | undefined
    if (pinned) {
      result = { items: pinned }
    } else {
      const config = nodeConfig(node)
      const maxTries = Math.max(1, Math.floor(Number(config.maxTries ?? 1)) || 1)
      const waitBetweenTries = Math.max(0, Number(config.waitBetweenTries ?? 0) || 0)
      let lastError = ''
      // Fresh per node: a stale per-attempt record from an earlier node
      // must never be reported as this node's attempts (B-M4).
      lastLegacyFailures = undefined
      lastLegacySummary = undefined
      lastLegacyStatus = undefined
      // Job 3, Phase 1: same freshness rule for the asked-agent record.
      lastAskedAgent = undefined
      let attemptResult: ExecutorResult | undefined
      for (let attempt = 0; attempt < maxTries; attempt++) {
        if (attempt > 0 && waitBetweenTries > 0) await sleep(waitBetweenTries)
        try {
          attemptResult = await runNodeOnce(node, mergedInput, inputGroups)
          break
        } catch (error) {
          lastError = error instanceof Error ? error.message : 'Node failed.'
          attemptResult = undefined
        }
      }
      if (!attemptResult) {
        nodeError = lastError || 'Node failed.'
        result = { items: [] }
      } else {
        result = attemptResult
      }
    }

    const durationMs = Date.now() - started

    // ── Wait: persist the run and pause. ─────────────────────────────
    if (!nodeError && result.wait) {
      const waitResult: NodeItemResult = {
        nodeId: node.id,
        name: node.name,
        type: node.type,
        ok: true,
        durationMs,
        items: mergedInput,
      }
      nodeResults.push(waitResult)
      ctx.onNodeDone?.(waitResult)
      try {
        await saveWaitingExecution({
          executionId,
          workflowId: ctx.workflowId ?? '',
          userId: ctx.userId,
          nodeId: node.id,
          resumeAt: result.wait.resumeAt,
          resumeKind: result.wait.resumeKind,
          state: {
            graph,
            items: mergedInput,
            nodeResults: [...nodeResults],
            vars,
          },
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Wait state could not be saved.'
        // Push first so finishRun stores this failed step too — the run
        // record must name the failure, not just the returned result.
        nodeResults.push({
          nodeId: node.id,
          name: node.name,
          type: node.type,
          ok: false,
          durationMs,
          items: [],
          error: message,
        })
        await finishRun('error', [])
        return {
          output: [],
          nodeResults,
          status: 'error',
          sources,
        }
      }
      await finishRun('waiting', [])
      return { output: [], nodeResults, status: 'waiting', sources }
    }

    // ── Split In Batches loop guard: a downstream join with a parent
    // outside the loop cannot be re-run honestly. ────────────────────
    if (!nodeError && result.loopItems && result.loopItems.length > 0) {
      const downstream = downstreamOf(node.id)
      const badJoin = [...downstream].find((id) =>
        [...(parents.get(id) ?? [])].some((parentId) => parentId !== node.id && !downstream.has(parentId)),
      )
      if (badJoin) {
        nodeError =
          `Split In Batches cannot loop: node "${byId.get(badJoin)?.name ?? badJoin}" joins ` +
          'a branch from outside the loop, so its other input would be lost on the next batch.'
      }
    }

    // ── Error handling per node config. ──────────────────────────────
    const config = nodeConfig(node)
    const onError =
      config.onError === 'continueErrorOutput' || config.onError === 'continueRegularOutput'
        ? config.onError
        : 'stop'
    if (nodeError) {
      const failedResult: NodeItemResult = {
        nodeId: node.id,
        name: node.name,
        type: node.type,
        ok: false,
        durationMs,
        items: [],
        error: nodeError,
        ...(LEGACY_TYPES.has(node.type) && lastLegacySummary ? { summary: lastLegacySummary } : {}),
        ...(LEGACY_TYPES.has(node.type) && lastLegacyStatus ? { status: lastLegacyStatus } : {}),
        // Job 3, Phase 1 (I3): an executeWorkflow step that ran B
        // carries the asked agent (name + child run id) on its result.
        ...(node.type === 'executeWorkflow' && lastAskedAgent ? { askedAgent: lastAskedAgent } : {}),
        // B-M4: the attempts the node actually tried (provider + status
        // + last-4), so the trace names what failed instead of only the
        // joined message string.
        ...(LEGACY_TYPES.has(node.type) && lastLegacyFailures ? { failures: lastLegacyFailures } : {}),
      }
      nodeResults.push(failedResult)
      ctx.onNodeDone?.(failedResult)
      completed.add(node.id)
      settled.add(node.id)
      if (onError === 'stop') {
        runStatus = 'error'
        if (graph.errorWorkflowId) {
          const dispatch = ctx.dispatchErrorWorkflow ?? dispatchErrorWorkflow
          try {
            await dispatch({
              userId: ctx.userId,
              errorWorkflowId: graph.errorWorkflowId,
              error: nodeError,
              workflowId: ctx.workflowId,
              executionId,
            })
          } catch {
            // Dispatch failure never replaces the original error.
          }
        }
        stopped = true
        break
      }
      const errItems = errorItems(mergedInput, nodeError, node.name)
      const errorEdges = (outgoing.get(node.id) ?? []).filter(
        (edge) => String(edge.label ?? '').trim().toLowerCase() === 'error',
      )
      if (onError === 'continueErrorOutput' && errorEdges.length > 0) {
        for (const edge of errorEdges) {
          takenEdges.add(edge.id)
          queue.push({ nodeId: edge.target, items: errItems, sourceId: node.id, outputName: 'error' })
        }
      } else if (onError === 'continueRegularOutput') {
        for (const edge of outgoing.get(node.id) ?? []) {
          takenEdges.add(edge.id)
          queue.push({ nodeId: edge.target, items: errItems, sourceId: node.id, outputName: null })
        }
      }
      notifyChildrenSettled(node.id)
      settleUnreachable()
      continue
    }

    // ── Success: record, then route outputs along edges. ────────────
    const outputs: Record<string, WorkflowItem[]> = result.outputs ?? { main: result.items }
    const primaryItems = result.items
    const nodeResult: NodeItemResult = {
      nodeId: node.id,
      name: node.name,
      type: node.type,
      ok: true,
      durationMs,
      items: primaryItems,
      // B-M4: a success after failover still names the failed attempts.
      ...(LEGACY_TYPES.has(node.type) && lastLegacySummary ? { summary: lastLegacySummary } : {}),
      ...(LEGACY_TYPES.has(node.type) && lastLegacyStatus ? { status: lastLegacyStatus } : {}),
      ...(LEGACY_TYPES.has(node.type) && lastLegacyFailures ? { failures: lastLegacyFailures } : {}),
      // AF-005 (M4): a native executor's own summary rides the same way
      // the legacy delegation's did (e.g. an ask node naming the
      // teammate that replied). Legacy nodes never set result.summary —
      // theirs rides the lastLegacy* slots above — so this spread can
      // never double-report.
      ...(!LEGACY_TYPES.has(node.type) && result.summary ? { summary: result.summary } : {}),
      // Job 3, Phase 1 (I3): an executeWorkflow step that ran B carries
      // the asked agent (name + child run id) on its result.
      ...(node.type === 'executeWorkflow' && lastAskedAgent ? { askedAgent: lastAskedAgent } : {}),
    }
    nodeResults.push(nodeResult)
    ctx.onNodeDone?.(nodeResult)
    if (primaryItems.length > 0) {
      nodeOutputs[node.name] = { json: primaryItems[0].json }
    }

    // Split In Batches: this batch flows downstream now; the remainder
    // is queued and runs after the current wave drains.
    if (result.loopItems && result.loopItems.length > 0) {
      const passes = (loopPasses.get(node.id) ?? 0) + 1
      loopPasses.set(node.id, passes)
      if (passes < MAX_LOOP_PASSES) {
        pendingLoops.push({ nodeId: node.id, items: result.loopItems })
      } else {
        runStatus = 'error'
        // Live per-step stream (G6a): this failure path used to push a
        // failed result without calling onNodeDone, so a started step
        // would never resolve — the hook fires here like everywhere else.
        const loopGuardResult: NodeItemResult = {
          nodeId: node.id,
          name: node.name,
          type: node.type,
          ok: false,
          durationMs: 0,
          items: [],
          error: `Split In Batches exceeded ${MAX_LOOP_PASSES} passes.`,
        }
        nodeResults.push(loopGuardResult)
        ctx.onNodeDone?.(loopGuardResult)
        stopped = true
        break
      }
    }

    completed.add(node.id)
    settled.add(node.id)
    routeOutputs(node, outputs)
    // H2: entry/trigger nodes pass the seed input through unchanged, and an
    // unconnected trigger (the formTrigger that only *defines* a form) is
    // itself terminal — so its untouched input items used to land first in
    // terminalOutput and shadow the workflow's real result (a form
    // submission returned the raw input, never the computed output).
    // Trigger-type nodes never contribute terminal output; the real
    // terminal nodes (output/code/llm/…) win. A graph whose only terminal
    // node is a trigger still falls back to the last node result below.
    if ((outgoing.get(node.id) ?? []).length === 0 && !TRIGGER_TYPES.has(node.type)) {
      terminalOutput.push(...primaryItems)
    }
    settleUnreachable()
  }

  let output =
    terminalOutput.length > 0
      ? terminalOutput
      : nodeResults.length > 0
        ? nodeResults[nodeResults.length - 1].items
        : inputItems
  // Agent-identity A4(b): the same partial-success rule as the string
  // path (see collectStepWarnings in executor.ts). A run whose LLM
  // answered and whose output node succeeded is a success with warnings
  // naming the failed/skipped steps — even when a later step failed and
  // stopped the run — and the run record above is written 'success' with
  // the failed step still stored honestly. Otherwise the status stands.
  // The answer for the check (and for the returned output) is the output
  // node's items: a failed terminal node leaves empty items behind,
  // which must not shadow the answer the output node already produced.
  const answerItems =
    [...nodeResults].reverse().find((step) => step.type === 'output' && step.ok)?.items ?? output
  const { warnings, partialSuccess } = collectStepWarnings(nodeResults, itemsToText(answerItems))
  if (partialSuccess) {
    runStatus = 'success'
    if (itemsToText(output).trim().length === 0) output = answerItems
  }
  // Plain-words answers (Job 5, W2/W4): the run's final output items
  // are scrubbed HERE, once, at terminal assembly — the item path's
  // equivalent of the string executor's final return. This is what
  // `finishRun` stores as the run record's `output` and what the
  // caller receives, so stored and returned agree. Only text items
  // (`json.input` strings — the user-facing answer) are scrubbed, as
  // NEW items: the node results' own items are never mutated, so
  // stored per-step data stays raw. Structured JSON items (no string
  // `input` — machine data, e.g. a webhook payload passing through)
  // are not answers and pass through untouched, so the scrub can never
  // corrupt JSON.
  const scrubbedOutput = scrubFinalOutputItems(output)
  await finishRun(runStatus, scrubbedOutput)
  return {
    output: scrubbedOutput,
    nodeResults,
    status: runStatus,
    sources,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/**
 * Scrub the final output items of an item-executor run (Job 5, W2).
 * Text items get a scrubbed copy of their `json.input`; every other
 * item is returned as-is. Pure, and never mutates its input.
 */
export function scrubFinalOutputItems(items: WorkflowItem[]): WorkflowItem[] {
  return items.map((item) => {
    const input = item.json?.input
    if (typeof input !== 'string') return item
    return { ...item, json: { ...item.json, input: scrubPlainAnswer(input) } }
  })
}
