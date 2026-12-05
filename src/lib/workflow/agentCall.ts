/**
 * Agent-to-agent calls (Job 3, Phase 1 — coordinator interface I1).
 *
 * One whole agent asks another whole agent by running the callee's full
 * graph through the existing `executeWorkflow` node. This file owns the
 * only guard on that call: a depth cap and a self-call refusal, both
 * enforced server-side (the builder pickers exclude the current agent
 * too, but a hand-built graph must not recurse).
 *
 * Depth counts nested agent calls already in progress: 0 at a top-level
 * run. A→B runs at depth 1, B→C at depth 2, and C may not call a fourth
 * agent (MAX_AGENT_CALL_DEPTH = 2, decision D3).
 *
 * No caller key is ever passed to the callee (decision D2): B resolves
 * its own key chain inside runWorkflow, exactly as the registry
 * `executeWorkflow` node already does.
 */

/** Nested agent calls stop at depth 2 (A→B→C allowed; C may not call a fourth agent). */
export const MAX_AGENT_CALL_DEPTH = 2

/**
 * Threaded through a run (coordinator interface I1/I4): `depth` is the
 * nested agent calls already in progress; `parentRunId` is the id of the
 * run that started this chain (set by runWorkflow, Lane B — Lane A only
 * threads the incoming value through, never invents it).
 */
export type AgentCallContext = { depth: number; parentRunId?: string }

/** The agent a step asked, carried on the trace / node result (coordinator interface I3). */
export type AskedAgent = { agentId: string; agentName: string; runId: string }

/**
 * Is this agent call allowed? Allowed iff caller !== callee AND
 * depth < MAX_AGENT_CALL_DEPTH. Errors are plain words and name the
 * callee where known. An empty caller id means the caller is unknown
 * (a direct graph run with no agent document) — the self-call check
 * cannot apply there, so only the depth rule is enforced; runWorkflow
 * always supplies the agent, so server runs are fully guarded.
 */
export function checkAgentCallAllowed(
  callerAgentId: string,
  calleeAgentId: string,
  depth: number,
): { ok: true } | { ok: false; error: string } {
  if (callerAgentId && callerAgentId === calleeAgentId) {
    return { ok: false, error: 'An agent cannot ask itself.' }
  }
  if (depth >= MAX_AGENT_CALL_DEPTH) {
    return {
      ok: false,
      error:
        `Cannot ask agent ${calleeAgentId}: that would be a third nested agent call, ` +
        `past the limit of ${MAX_AGENT_CALL_DEPTH} nested agent calls.`,
    }
  }
  return { ok: true }
}
