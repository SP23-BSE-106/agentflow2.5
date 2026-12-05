import type { WorkflowGraph } from '@/lib/mongo/workflow'
import type { AgentKey, InferenceFailure } from '@/lib/llm'
import type { Agent } from '@/lib/mongo/agent'
import type { AgentCallContext, AskedAgent } from '@/lib/workflow/agentCall'
import type { StepEvent, StepEventHandler } from '@/lib/workflow/executeStream'
import { stepStartedMessage } from '@/lib/workflow/executeStream'
import { runWorkflowNode, type RunContext, type SupportClassification } from '@/lib/workflow/nodeRunner'
import { chooseBranchEdge } from '@/lib/workflow/branching'
import { parseTopK } from '@/lib/rag/grounding'
import { validateWorkflowGraph } from '@/lib/workflow/condition'
import { scrubPlainAnswer } from '@/lib/workflow/plainAnswer'

export type TraceStepStatus = 'ok' | 'failed' | 'skipped'

export type TraceStep = {
  nodeId: string
  name: string
  type: string
  ok: boolean
  durationMs: number
  summary: string
  /** The failing step's own detail (e.g. the provider's rejection), when it has one — the summary stays short for the log, the detail is what a caller shows. */
  error?: string
  /**
   * Honest outcome for the stored step (agent-identity A4(c)): 'skipped'
   * when a node did nothing on purpose (RAG with no documents in the
   * base). Absent means the status derives from `ok` as before.
   */
  status?: TraceStepStatus
  /** Per-attempt records (B-M4): provider + model + source + last-4 +
   * status for every key the step tried. Last-4 only, never key material. */
  failures?: InferenceFailure[]
  /**
   * Support workflow (S3): the classifier step's structured
   * classification, so the run record shows what was classified.
   */
  classification?: SupportClassification
  /** Support workflow (S3): the route a condition step tested ('A'–'D'). */
  route?: 'A' | 'B' | 'C' | 'D'
  /** Support workflow (S2): the suggest step's generated questions. */
  suggestions?: string[]
  /**
   * Job 2 (S7, Lane E repair E1): the node's config.role ('greet' |
   * 'suggest' | 'classify' | 'answer' | undefined) — carried so the
   * partial-success rule can tell an answering LLM step from a
   * classifier/greet/suggest one. Extend, don't replace.
   */
  role?: string
  /**
   * Job 3, Phase 1 (coordinator interface I3): the agent this step
   * asked, with B's name and the child run id. Extend-only.
   */
  askedAgent?: AskedAgent
}

/**
 * The step-outcome view shared by both executors and runWorkflow:
 * anything with a name, a type, an ok flag, and optional detail. Trace
 * steps and item-executor node results both fit it.
 */
export type StepOutcomeView = {
  name: string
  type: string
  ok: boolean
  error?: string
  summary?: string
  status?: string
  /** Job 2 (S7, E1): the node's config.role, when the step carries it. */
  role?: string
  /** Job 3, Phase 1 (I3): the agent this step asked, when it asked one. */
  askedAgent?: AskedAgent
}

/** Plain-words name for one failed step: "The 'Retrieve Context' step failed: …" */
export function describeStepFailure(step: StepOutcomeView): string {
  const detail = (step.error ?? step.summary ?? 'it failed').trim() || 'it failed'
  return `The '${step.name}' step failed: ${detail}`
}

/** Plain-words name for one skipped step: "The 'Retrieve Context' step was skipped: …" */
export function describeStepSkipped(step: StepOutcomeView): string {
  const detail = (step.summary ?? step.error ?? 'it was skipped').trim() || 'it was skipped'
  return `The '${step.name}' step was skipped: ${detail}`
}

/**
 * Live per-step stream (G6a): build the SSE events for one trace step.
 * `stepStartedEvent` fires before the node runs; `stepFinishedEvent`
 * fires after, carrying the exact TraceStep the trace holds — the
 * builder (wave-2 G6b) paints from `step`, and the message is the
 * plain-words text it shows. A failed step's message is the same
 * `describeStepFailure` text the builder already shows on a failed card.
 */
export function stepStartedEvent(node: { nodeId: string; name: string; type: string }): StepEvent {
  return {
    type: 'step-started',
    nodeId: node.nodeId,
    name: node.name,
    nodeType: node.type,
    message: stepStartedMessage(node.name),
  }
}

export function stepFinishedEvent(step: TraceStep): StepEvent {
  const message = step.ok ? `The '${step.name}' step finished.` : describeStepFailure(step)
  return step.ok
    ? {
        type: 'step-done',
        nodeId: step.nodeId,
        name: step.name,
        nodeType: step.type,
        durationMs: step.durationMs,
        message,
        step,
      }
    : {
        type: 'step-failed',
        nodeId: step.nodeId,
        name: step.name,
        nodeType: step.type,
        durationMs: step.durationMs,
        message,
        step,
      }
}

/**
 * Partial-success semantics (agent-identity A4(b), DECIDED — the same
 * rule on both execution paths):
 *
 * - No failed steps → not partial success; warnings name only skipped
 *   steps (a skipped RAG step still deserves a plain-words note).
 * - Failed steps, but the LLM node answered (an ok LLM step exists and
 *   the run output is non-empty) AND the output node succeeded → partial
 *   success: the run is ok:true and `warnings` names every failed and
 *   skipped step. The stored steps still record the failure honestly.
 * - Failed steps without both of those → not partial success: the run
 *   fails and the caller reports the failed steps by name.
 *
 * Job 2 (S7, Lane E repair E1) — what counts as "the LLM answered":
 * only an ANSWERING LLM step. The classifier's three lines are control
 * flow, not an answer, and a skipped greet/suggest never answered
 * anything; the old rule counted ANY ok LLM step (including the
 * classifier and skipped greet/suggest nodes), so when the
 * answer/clarify LLM failed under provider quota the run returned 200
 * with the classifier output — or the raw input — served as the answer
 * (live proof run 2, P4/P5). A role-less LLM step still counts: legacy
 * answer nodes carry no role, and the clarify node carries none either.
 *
 * `outputText` is the run's final output text (the answer, when one
 * exists). A run whose LLM answered but whose output node never ran
 * (e.g. a graph with no output node, or a failure that stopped the run
 * before it) is NOT partial success under this rule.
 */
export function collectStepWarnings(
  steps: readonly StepOutcomeView[],
  outputText: string,
): { warnings: string[]; partialSuccess: boolean } {
  const failed = steps.filter((step) => !step.ok)
  const skipped = steps.filter((step) => step.ok && step.status === 'skipped')
  const warnings = [
    ...failed.map(describeStepFailure),
    ...skipped.map(describeStepSkipped),
  ]
  if (failed.length === 0) return { warnings, partialSuccess: false }
  const llmAnswered =
    steps.some(
      (step) =>
        step.type === 'llm' &&
        step.ok &&
        step.status !== 'skipped' &&
        // E1: only an answering LLM step counts — never the classifier
        // (its three lines are control flow, not an answer), never a
        // greet/suggest step. Role-less LLM steps still count: legacy
        // answer nodes and the clarify node carry no config.role.
        step.role !== 'greet' &&
        step.role !== 'suggest' &&
        step.role !== 'classify',
    ) && outputText.trim().length > 0
  const outputOk = steps.some((step) => step.type === 'output' && step.ok)
  return { warnings, partialSuccess: llmAnswered && outputOk }
}

export type ExecutionResult = {
  output: string
  trace: TraceStep[]
  sources: Array<{ text: string; similarity: number; documentId?: string; documentName?: string | null }>
  provider: string | null
  model: string | null
  /** Support workflow (S2): suggested questions from the opening run. */
  suggestions?: string[]
}

/**
 * Single-agent graph run. Node behaviour lives in exactly one place —
 * src/lib/workflow/nodeRunner.ts — which the multi-agent orchestrator also
 * calls, so the same graph cannot mean two different things depending on
 * which endpoint ran it.
 *
 * Traversal is breadth-first from the trigger node. A Condition node follows
 * only the outgoing edge the one shared branch-selection rule picks
 * (`chooseBranchEdge` in `src/lib/workflow/branching.ts` — label match
 * wins; unlabeled → first edge true / last edge false), the same rule the
 * orchestrator uses, so the same graph + input branches identically on
 * every execution path.
 */
export async function executeWorkflow(graph: WorkflowGraph, input: string, userId: string, options?: { topK?: number; agentKey?: AgentKey; agent?: Agent | null; agentKeys?: AgentKey[]; deadKeys?: Set<string>; greet?: boolean; history?: Array<{ role: 'user' | 'assistant'; text: string }>; opening?: boolean; agentCall?: AgentCallContext; /**
   * Live per-step stream (G6a): invoked once per step — `step-started`
   * before the node runs, `step-done` / `step-failed` after — with the
   * exact TraceStep the trace holds. Absent = no streaming, as today.
   */
  onStep?: StepEventHandler }): Promise<ExecutionResult> {
  const nodes = graph?.nodes || []
  const edges = graph?.edges || []
  const trace: TraceStep[] = []
  const sources: Array<{ text: string; similarity: number; documentId?: string; documentName?: string | null }> = []
  let provider: string | null = null
  let model: string | null = null

  // A workflow with an unsafe Condition node is refused before anything runs.
  const graphError = validateWorkflowGraph(graph)
  if (graphError) {
    trace.push({ nodeId: '', name: 'workflow', type: 'validation', ok: false, durationMs: 0, summary: graphError })
    return { output: input, trace, sources, provider, model }
  }

  if (!nodes.length) {
    return { output: input, trace, sources, provider, model }
  }

  const byId = new Map(nodes.map((node) => [node.id, node]))
  const outgoing = new Map<string, typeof edges>()
  for (const edge of edges) {
    const list = outgoing.get(edge.source) || []
    list.push(edge)
    outgoing.set(edge.source, list)
  }

  const trigger = nodes.find((node) => node.type === 'trigger') || nodes[0]
  const queue: string[] = [trigger.id]
  const visited = new Set<string>()
  let state = input
  const topK = parseTopK(options?.topK, 3)
  // Agent-identity A3 (interface 9): the greeting instruction goes to
  // the FIRST LLM node with role 'answer' (or no role) only — never to
  // greet/suggest/classify nodes. Consumed here (not in the dispatcher)
  // so a graph with several LLM nodes introduces the agent once, at the
  // first answering node. A greet-role node that already said hello on
  // the opening call does not consume it either: runWorkflow clears
  // `greet` for those runs before the walk starts.
  let greetRemaining = options?.greet ?? false
  // Support workflow (interface 6): one run-scoped context for the
  // whole walk — the classifier writes `classification`, RAG writes
  // `retrieval`, the suggest node writes `suggestions`. Fresh per run;
  // never marker text in state.
  const runContext: RunContext = {}
  // A Condition node's verdict is control flow, not data: it decides which
  // edge is followed, but the data state passing downstream is unchanged.
  // (The old code replaced the state with 'true'/'false', so everything
  // after a condition only ever saw the verdict and the payload was lost.)
  const verdicts = new Map<string, 'true' | 'false'>()

  while (queue.length) {
    const id = queue.shift()!
    if (visited.has(id)) continue
    visited.add(id)
    const node = byId.get(id)
    if (!node) continue

    const start = Date.now()
    // Live per-step stream (G6a): the step starts now — the matching
    // step-done / step-failed event fires after the node returns below.
    options?.onStep?.(stepStartedEvent({ nodeId: node.id, name: node.name, type: node.type }))
    // O4(a) repair (Lane R): the agent is threaded through, so legacy LLM
    // nodes see the agent-level `model` fallback in runWorkflowNode. Keys
    // still resolve through `agentKey` only — the agent object carries
    // the model, never a key.
    const nodeRole = typeof node.config?.role === 'string' && node.config.role.trim() ? node.config.role.trim() : undefined
    const isAnswerNode = node.type === 'llm' && (nodeRole === undefined || nodeRole === 'answer')
    const useGreet = isAnswerNode && greetRemaining
    if (isAnswerNode) greetRemaining = false
    // Job 3, Phase 1 (I4): the nested-call context threads into
    // runWorkflowNode for the executeWorkflow node ONLY — every other
    // node type ignores it, and the depth counter is only meaningful
    // on an agent-calling step.
    const result = await runWorkflowNode({ node, userId, input: state, originalInput: input, topK, agent: options?.agent, agentKey: options?.agentKey, agentKeys: options?.agentKeys, deadKeys: options?.deadKeys, greet: useGreet, history: options?.history, opening: options?.opening, runContext, ...(node.type === 'executeWorkflow' && options?.agentCall ? { agentCall: options.agentCall } : {}) })
    // Live per-step stream (G6a): the event carries the exact step the
    // trace holds — built once, pushed, then emitted.
    const traceStep: TraceStep = { nodeId: node.id, name: node.name, type: node.type, ok: result.ok, durationMs: Date.now() - start, summary: result.summary, error: result.error, ...(nodeRole ? { role: nodeRole } : {}), ...(result.status ? { status: result.status } : {}), ...(result.failures ? { failures: result.failures } : {}), ...(result.classification ? { classification: result.classification } : {}), ...(result.route ? { route: result.route } : {}), ...(result.suggestions ? { suggestions: result.suggestions } : {}), ...(result.askedAgent ? { askedAgent: result.askedAgent } : {}) }
    trace.push(traceStep)
    options?.onStep?.(stepFinishedEvent(traceStep))
    if (result.provider) provider = result.provider
    if (result.model) model = result.model
    if (result.sources) sources.push(...result.sources)
    if (node.type === 'condition' && result.ok) {
      verdicts.set(node.id, result.state === 'true' ? 'true' : 'false')
    } else {
      state = result.state
    }

    const nextEdges = outgoing.get(id) || []
    if (node.type === 'condition' && nextEdges.length > 1) {
      const chosen = chooseBranchEdge(nextEdges, verdicts.get(id) === 'true')
      if (chosen) queue.push(chosen.target)
    } else {
      for (const edge of nextEdges) queue.push(edge.target)
    }
  }

  // Plain-words answers (Job 5, W2/W4): the run's final output text —
  // the answer the caller receives — is scrubbed HERE, once, at the
  // end of the walk. Never per node and never inside the LLM call, so
  // the state the condition chain tests and every trace summary keep
  // their raw text (the classifier's CATEGORY lines are control flow,
  // not an answer, and are never scrubbed). The two early returns
  // above echo the caller's input on a validation/empty-graph failure,
  // not an answer, so they are left untouched. runWorkflow stores this
  // same `output` on the run record, so stored and returned agree.
  return {
    output: scrubPlainAnswer(state),
    trace,
    sources,
    provider,
    model,
    ...(runContext.suggestions ? { suggestions: runContext.suggestions } : {}),
  }
}
