"use client";

import * as React from "react";
import Link from "next/link";
import {
  Plus, Cpu, ArrowUpRight, Trash2, Play, Calendar,
  Layers, ChevronRight, Loader2, AlertTriangle, Shield,
  History, RotateCcw
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { SchedulePicker } from "@/components/triggers/SchedulePicker";
import { WebhookPanel } from "@/components/triggers/WebhookPanel";
import { houseSpringTransition as houseSpring } from "@/lib/motion/spring";
import { AGENT_ROLES } from "@/lib/agents/validation";
import { agentStatusLabel, agentToggleLabel, toggleAgentStatus } from "@/lib/agents/status";
import { EmptyState } from "@/components/ui/EmptyState";
import type { Agent } from "@/lib/mongo/agent";

type AgentRow = Omit<Agent, "_id"> & { _id: string };

const PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  groq: "Groq",
  gemini: "Gemini",
  cohere: "Cohere",
};

function formatDate(d: Date | string) {
  return new Date(d).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

type VersionRow = {
  _id: string;
  version: number | string;
  createdAt: string;
  notes?: string;
};

/**
 * Persona display rule (Lane C, agent-identity A1/A2).
 *
 * An agent only "has" a persona when its stored systemPrompt carries real
 * words. Saved agents today have systemPrompt "" (or nothing at all), so
 * the page must show the plain-words empty note instead of a blank box.
 * Whitespace-only text counts as empty. The rule lives here as a pure
 * function so the phase-3 case file can pin it down.
 */
export type PersonaDisplayState = "empty" | "saved";
export function personaDisplayState(systemPrompt?: string | null): PersonaDisplayState {
  return systemPrompt && systemPrompt.trim() ? "saved" : "empty";
}

/** Shown when an agent has no saved persona — never a blank box. */
export const PERSONA_EMPTY_NOTE =
  "No persona saved yet — this agent answers from your description until you add one.";

/** Plain-words label for each job an agent can have (AGENT_ROLES). */
export const AGENT_ROLE_LABELS: Record<string, string> = {
  supervisor: "Supervisor — leads the work",
  planner: "Planner — plans the steps",
  researcher: "Researcher — finds facts",
  writer: "Writer — writes the words",
  reviewer: "Reviewer — checks the work",
  critic: "Critic — questions the work",
  fact_checker: "Fact checker — checks the facts",
  analyst: "Analyst — studies the numbers",
  custom: "Custom — a job of your own",
};

function roleLabel(role?: string | null): string {
  if (!role) return "No set job yet";
  return AGENT_ROLE_LABELS[role] ?? role.replace(/_/g, " ");
}

/**
 * Persona section (Lane C, agent-identity A1/A2): shows and edits how an
 * agent acts, for agents that already exist.
 *
 * 1. Pick the agent's job — what kind of helper it is.
 * 2. Write how it should act — in plain words: who it is, how it should
 *    talk, and what it should never do.
 * 3. Save — the words are stored on the agent with PATCH /api/agents/[id]
 *    { systemPrompt, role }, so every chat from then on uses them.
 *
 * The stored words are shown when they exist; when systemPrompt is empty
 * the plain-words note above is shown instead — never an empty box, and
 * never a raw field name. The text is the user's own words, not a secret,
 * and it is never logged anywhere.
 */
function PersonaSection({
  agent,
  onAgentUpdated,
}: {
  agent: AgentRow;
  onAgentUpdated: (updated: AgentRow) => void;
}) {
  const hasPersona = personaDisplayState(agent.systemPrompt) === "saved";
  const [draft, setDraft] = React.useState(agent.systemPrompt ?? "");
  const [role, setRole] = React.useState(agent.role ?? "");
  const [saving, setSaving] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);

  const handleSavePersona = async () => {
    setSaving(true);
    setNotice(null);
    setSaveError(null);
    try {
      const body: { systemPrompt: string; role?: string } = { systemPrompt: draft };
      if (role) body.role = role;
      const res = await fetch(`/api/agents/${agent._id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Saving did not work.");
      onAgentUpdated(data as AgentRow);
      setNotice("Saved. This agent will now act this way when it answers.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Saving did not work.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2">
      <h4 className="text-xs font-semibold text-[var(--text)] flex items-center gap-1.5">
        <Shield className="h-3.5 w-3.5 text-[var(--accent)]" />
        How this agent acts
      </h4>
      <p className="text-xs text-[var(--muted)]">
        This is the personality and instructions your agent follows when it
        answers. Write it in plain words — who the agent is, how it should
        talk, and what it should never do.
      </p>
      {!hasPersona ? (
        <p className="text-xs text-[var(--text)]">{PERSONA_EMPTY_NOTE}</p>
      ) : (
        <p className="text-xs text-[var(--muted)]">
          Saved persona — this is what your agent follows today.
          {agent.role && <> Job: {roleLabel(agent.role)}.</>}
        </p>
      )}
      {notice && (
        <p className="text-xs text-[var(--text)]" role="status">{notice}</p>
      )}
      {saveError && (
        <p className="text-xs text-[var(--danger)]" role="alert">{saveError}</p>
      )}

      {/* Step 1 — the agent's job */}
      <label className="block space-y-1">
        <span className="text-xs font-semibold text-[var(--text)]">
          1. What kind of helper is this?
        </span>
        <select
          value={role}
          onChange={(e) => setRole(e.target.value)}
          className="input w-full"
          aria-label="What kind of helper is this agent"
        >
          <option value="">No set job yet — pick one</option>
          {AGENT_ROLES.map((r) => (
            <option key={r} value={r}>
              {AGENT_ROLE_LABELS[r] ?? r}
            </option>
          ))}
        </select>
      </label>

      {/* Step 2 — how it should act */}
      <label className="block space-y-1">
        <span className="text-xs font-semibold text-[var(--text)]">
          2. Write how it should act
        </span>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={4}
          placeholder="Example: You are a friendly shop helper. Greet visitors by name, answer in short plain words, and never guess about prices."
          className="input w-full"
          aria-label="How this agent should act"
        />
      </label>

      {/* Step 3 — save */}
      <button
        onClick={handleSavePersona}
        disabled={saving}
        className="btn btn-primary"
      >
        {saving ? (
          <Loader2 className="icon-xs animate-spin mr-1" />
        ) : null}
        3. Save how this agent acts
      </button>
    </div>
  );
}

/**
 * Versions, schedule & webhook panel (H22 + H23 + T1/T2).
 *
 * Per agent: lists the saved versions with a Restore button (POST
 * /api/agents/:id/versions/:version/restore), a click-to-set schedule
 * (SchedulePicker — PATCH /api/agents/:id {schedule:{cron, timezone}}),
 * and the webhook addresses (WebhookPanel — test + live, with a listen
 * step and a test-send step).
 */
function AgentDetails({
  agent,
  onAgentUpdated,
}: {
  agent: AgentRow;
  onAgentUpdated: (updated: AgentRow) => void;
}) {
  const [versions, setVersions] = React.useState<VersionRow[] | null>(null);
  const [versionsError, setVersionsError] = React.useState<string | null>(null);
  const [restoring, setRestoring] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<string | null>(null);
  // Two-tap restore (Apple-fix m3): the first tap arms the confirm, the
  // second carries it out — no blocking browser confirm dialog.
  const [restoreConfirm, setRestoreConfirm] = React.useState<string | null>(null);
  // Last-received webhook fields are written by the webhook route (Lane B);
  // they are not on the Agent type yet, so read them only if present.
  const webhookFields = agent as AgentRow & {
    webhookLastReceivedAt?: string | Date | null;
    webhookLastReceivedSummary?: string | null;
  };

  // Versions are loaded when the panel mounts (it only renders when the
  // agent is expanded). The fetch lives in an async continuation so no
  // setState runs synchronously in the effect body (react-hooks rule).
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/agents/${agent._id}/versions`, {
          credentials: "include",
        });
        if (!res.ok) throw new Error("Failed to load versions.");
        const data = (await res.json()) as VersionRow[];
        if (!cancelled) setVersions(data);
      } catch (err) {
        if (!cancelled) {
          setVersionsError(err instanceof Error ? err.message : "Failed to load versions.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agent._id]);

  const loadVersions = async () => {
    setVersionsError(null);
    try {
      const res = await fetch(`/api/agents/${agent._id}/versions`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load versions.");
      setVersions((await res.json()) as VersionRow[]);
    } catch (err) {
      setVersionsError(err instanceof Error ? err.message : "Failed to load versions.");
    }
  };

  const handleRestore = async (version: number | string) => {
    if (restoreConfirm !== String(version)) {
      setRestoreConfirm(String(version));
      return;
    }
    setRestoreConfirm(null);
    setRestoring(String(version));
    setMessage(null);
    try {
      const res = await fetch(`/api/agents/${agent._id}/versions/${version}/restore`, {
        method: "POST",
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Restore failed.");
      onAgentUpdated(data as AgentRow);
      setMessage(`Restored version ${version}. The agent now runs that workflow.`);
      await loadVersions();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Restore failed.");
    } finally {
      setRestoring(null);
    }
  };

  return (
    <div className="mt-4 border-t border-[var(--border)] pt-4 space-y-5">
      {message && (
        <p className="text-xs text-[var(--text)]" role="status">{message}</p>
      )}

      {/* Persona — how this agent acts (Lane C, agent-identity A1/A2) */}
      <PersonaSection agent={agent} onAgentUpdated={onAgentUpdated} />

      {/* Schedule by clicking (T1) + honesty about auto-running (T9) */}
      <SchedulePicker
        agentId={agent._id}
        agentName={agent.name}
        schedule={agent.schedule ?? null}
        onScheduleSaved={(schedule) => onAgentUpdated({ ...agent, schedule })}
      />

      {/* Webhook by clicking (T2) — Lane C links here with #webhook */}
      <WebhookPanel
        agentId={agent._id}
        agentName={agent.name}
        agentStatus={agent.status}
        webhookLastReceivedAt={webhookFields.webhookLastReceivedAt}
        webhookLastReceivedSummary={webhookFields.webhookLastReceivedSummary}
      />

      {/* Versions (H22) */}
      <div className="space-y-2">
        <h4 className="text-xs font-semibold text-[var(--text)] flex items-center gap-1.5">
          <History className="h-3.5 w-3.5 text-[var(--accent)]" />
          Versions
        </h4>
        {versionsError && (
          <p className="text-xs text-[var(--danger)]" role="alert">{versionsError}</p>
        )}
        {!versions && !versionsError && (
          <p className="text-xs text-[var(--muted)] flex items-center gap-2">
            <Loader2 className="icon-xs animate-spin" /> Loading versions…
          </p>
        )}
        {versions && versions.length === 0 && (
          <p className="text-xs text-[var(--muted)]">No versions saved yet.</p>
        )}
        {versions && versions.length > 0 && (
          <ul className="space-y-1">
            {versions.map((v) => (
              <li key={v._id} className="flex items-center gap-3 flex-wrap text-xs">
                <span className="font-mono font-semibold text-[var(--text)]">v{v.version}</span>
                <span className="text-[var(--muted)]">{formatDate(v.createdAt)}</span>
                {v.notes && <span className="text-[var(--muted)]">{v.notes}</span>}
                <button
                  onClick={() => handleRestore(v.version)}
                  disabled={restoring === String(v.version)}
                  className="btn btn-ghost"
                  title={`Restore version ${v.version}`}
                >
                  {restoring === String(v.version) ? (
                    <Loader2 className="icon-xs animate-spin" />
                  ) : (
                    <RotateCcw className="icon-xs mr-1" />
                  )}
                  {restoreConfirm === String(v.version) ? "Confirm restore" : "Restore"}
                </button>
                {restoreConfirm === String(v.version) && (
                  <>
                    <span className="text-[var(--muted)]">
                      Restoring makes the current draft a new version, so nothing is lost.
                    </span>
                    <button
                      type="button"
                      onClick={() => setRestoreConfirm(null)}
                      className="btn btn-ghost"
                    >
                      Keep current version
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export default function AgentsPage() {
  const [agents, setAgents] = React.useState<AgentRow[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [deleting, setDeleting] = React.useState<string | null>(null);
  // Two-tap delete (Apple-fix m3): the first tap arms the confirm, the
  // second carries it out — no blocking browser confirm dialog.
  const [deleteConfirm, setDeleteConfirm] = React.useState<string | null>(null);
  // Job 6 (S2): which agent's Pause/Start PATCH is in flight.
  const [toggling, setToggling] = React.useState<string | null>(null);
  // H22/H23: which agent's Versions & schedule panel is open.
  const [expanded, setExpanded] = React.useState<string | null>(null);
  // Reduced motion: the details panel mounts instantly instead of springing.
  const reduceMotion = useReducedMotion();
  const panelTransition = reduceMotion ? { duration: 0 } : houseSpring;

  const handleAgentUpdated = React.useCallback((updated: AgentRow) => {
    setAgents((prev) => prev.map((a) => (a._id === updated._id ? { ...a, ...updated } : a)));
  }, []);

  // ── Fetch agents ────────────────────────────────────────────────────────
  React.useEffect(() => {
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch("/api/agents", {
          credentials: 'include',
        });
        if (!res.ok) throw new Error("Failed to load agents.");
        const data = await res.json();
        setAgents(data as AgentRow[]);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Unknown error");
      } finally {
        setLoading(false);
      }
    };
    load();
  }, []);

  // ── Pause / Start agent (Job 6, S2) ────────────────────────────────────
  // One tap, no form: PATCH /api/agents/[id] { status } — the same
  // pattern the analytics page's toggle uses, and the endpoint already
  // accepts 'paused'. The list updates in place from the returned
  // status; no page reload. Draft agents get no button (see the row
  // below): a draft has never run, so there is nothing to pause.
  const handleToggleStatus = async (agent: AgentRow) => {
    setToggling(agent._id);
    try {
      const result = await toggleAgentStatus(agent._id, agent.status);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      const next = result.status;
      handleAgentUpdated({ ...agent, status: next });
    } finally {
      setToggling(null);
    }
  };

  // ── Delete agent ────────────────────────────────────────────────────────
  const handleDelete = async (id: string) => {
    if (deleteConfirm !== id) {
      setDeleteConfirm(id);
      return;
    }
    setDeleteConfirm(null);
    setDeleting(id);
    try {
      const res = await fetch(`/api/agents/${id}`, {
        method: "DELETE",
        credentials: 'include',
      });
      if (!res.ok) throw new Error("Delete failed.");
      setAgents((prev) => prev.filter((a) => a._id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete.");
    } finally {
      setDeleting(null);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-8 text-left">
        {/* Page header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="font-h1 font-bold text-[var(--text)] flex items-center gap-2">
              <Cpu className="icon-lg text-[var(--accent)]" />
              My Agents
            </h2>
            <p className="text-xs text-[var(--muted)]">
              These are your helpers. Pick one to open it and change how it works,
              or make a new one.
            </p>
          </div>
          <Link href="/dashboard/agents/create" className="btn btn-primary shrink-0">
            <Plus className="icon-xs mr-1.5" />
            Make an agent
          </Link>
        </div>

        {/* Loading */}
        {loading && (
          <div className="flex items-center justify-center py-20 gap-3">
            <Loader2 className="icon-lg text-[var(--accent)] animate-spin" />
            <span className="text-xs text-[var(--muted)]">Loading agents…</span>
          </div>
        )}

        {/* Error */}
        {!loading && error && (
          <div className="notice notice-danger" role="alert">
            <span className="flex items-center gap-2">
              <AlertTriangle className="icon-sm shrink-0" />
              {error}
            </span>
          </div>
        )}

        {/* Empty state */}
        {!loading && !error && agents.length === 0 && (
          <EmptyState
            title="No agents yet"
            hint="An agent is a helper that does a job for you. Describe what you want in plain words and we will build it for you."
          >
            <Link href="/dashboard/agents/create" className="btn btn-primary inline-flex">
              <Plus className="icon-xs mr-1.5" />
              Make your first agent
            </Link>
          </EmptyState>
        )}

        {/* Agents list — ruled rows, not cards */}
        {!loading && !error && agents.length > 0 && (
          <>
            {/* Summary line */}
            <p className="text-xs text-[var(--muted)]">
              {agents.length} agent{agents.length !== 1 ? "s" : ""}
              {" · "}
              {agents.filter((a) => a.status === "active").length} Running
              {" · "}
              {agents.filter((a) => a.status === "paused").length} Paused
              {" · "}
              {agents.filter((a) => a.status !== "active" && a.status !== "paused").length} Draft
            </p>

            <div>
              {agents.map((agent) => {
                const nodeCount = agent.workflow?.nodes?.length ?? 0;
                const providerLabel = PROVIDER_LABELS[agent.llmProvider ?? ""] ?? agent.llmProvider ?? "—";

                return (
                  <article key={agent._id} className="ruled-row">
                    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                      <div className="space-y-1 flex-1 min-w-0">
                        <div className="flex items-center gap-3 flex-wrap">
                          <span className="text-sm font-semibold text-[var(--text)] truncate min-w-0">
                            {agent.name}
                          </span>
                          <span className="status-line">
                            <span
                              className={`lamp ${agent.status === "active" ? "lamp-ok" : agent.status === "paused" ? "lamp-paused" : "lamp-soon"}`}
                            />
                            {agentStatusLabel(agent.status)}
                          </span>
                        </div>
                        <p className="text-xs text-[var(--muted)] line-clamp-2">
                          {agent.description || agent.prompt?.slice(0, 80) || "No description"}
                        </p>
                        <div className="flex items-center gap-4 flex-wrap text-[11px] text-[var(--muted)]">
                          <span className="flex items-center gap-1">
                            <Layers className="h-3 w-3" />
                            {nodeCount} step{nodeCount !== 1 ? "s" : ""}
                          </span>
                          {agent.role && (
                            <span className="flex items-center gap-1">
                              <Shield className="h-3 w-3 text-[var(--accent)]" />
                              {agent.role}
                            </span>
                          )}
                          {agent.llmProvider && (
                            <span className="flex items-center gap-1">
                              <Cpu className="h-3 w-3" />
                              {providerLabel}
                            </span>
                          )}
                          <span className="flex items-center gap-1">
                            <Calendar className="h-3 w-3" />
                            {formatDate(agent.createdAt)}
                          </span>
                        </div>

                        {/* Capabilities */}
                        {agent.capabilities && agent.capabilities.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {agent.capabilities.map((cap: { name: string; description?: string }) => (
                              <span
                                key={cap.name}
                                className="text-[11px] border border-[var(--border)] rounded-[2px] px-1.5 py-0.5 text-[var(--muted)] break-all"
                              >
                                {cap.name}
                              </span>
                            ))}
                          </div>
                        )}

                        {/* Tags */}
                        {agent.tags && agent.tags.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {agent.tags.map((tag) => (
                              <span
                                key={tag}
                                className="text-[11px] font-mono border border-[var(--border)] rounded-[2px] px-1.5 py-0.5 text-[var(--muted)] break-all"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Actions */}
                      <div className="flex items-center gap-2 shrink-0 flex-wrap">
                        {agentToggleLabel(agent.status) && (
                          <button
                            onClick={() => handleToggleStatus(agent)}
                            disabled={toggling === agent._id}
                            className="btn btn-secondary"
                            title={
                              agent.status === "active"
                                ? "Pause this agent — it will not run until you start it again"
                                : "Start this agent again"
                            }
                            aria-label={`${agentToggleLabel(agent.status)} ${agent.name}`}
                          >
                            {toggling === agent._id ? (
                              <Loader2 className="icon-xs animate-spin mr-1" />
                            ) : null}
                            {agentToggleLabel(agent.status)}
                          </button>
                        )}
                        <button
                          onClick={() => setExpanded(expanded === agent._id ? null : agent._id)}
                          className="btn btn-secondary"
                          aria-expanded={expanded === agent._id}
                          title="Versions, timetable and webhook"
                        >
                          <History className="icon-xs mr-1" />
                          Versions & triggers
                        </button>
                        <Link
                          href={`/workflow-builder?agentId=${agent._id}&agentName=${encodeURIComponent(agent.name)}`}
                          className="btn btn-secondary"
                        >
                          <ArrowUpRight className="icon-xs mr-1" />
                          Open and edit
                        </Link>
                        <Link
                          href={`/testing-sandbox?agentId=${agent._id}&name=${encodeURIComponent(agent.name)}`}
                          className="btn btn-ghost min-w-11"
                          title="Try it out"
                          aria-label="Try it out"
                        >
                          <Play className="icon-xs" />
                          Try it out
                        </Link>
                        {/* A divider before Delete (m8 fix): the two
                            icon-adjacent actions must not be one slip apart. */}
                        <span className="h-6 w-px bg-[var(--border)]" aria-hidden />
                        <button
                          onClick={() => handleDelete(agent._id)}
                          disabled={deleting === agent._id}
                          className="btn btn-ghost min-w-11 text-[var(--danger)]"
                          title="Delete agent"
                          aria-label="Delete agent"
                        >
                          {deleting === agent._id ? (
                            <Loader2 className="icon-xs animate-spin" />
                          ) : (
                            <Trash2 className="icon-xs" />
                          )}
                          {deleteConfirm === agent._id ? "Confirm delete" : "Delete"}
                        </button>
                        {deleteConfirm === agent._id && (
                          <button
                            type="button"
                            onClick={() => setDeleteConfirm(null)}
                            className="btn btn-ghost"
                          >
                            Keep agent
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Versions & schedule panel (H22 + H23) — springs open
                        from its trigger row on the house spring, and exits
                        along the same path (M5/M7 fix). */}
                    <AnimatePresence initial={false}>
                      {expanded === agent._id && (
                        <motion.div
                          key="details"
                          initial={reduceMotion ? false : { height: 0, opacity: 0 }}
                          animate={{ height: "auto", opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }}
                          transition={panelTransition}
                          style={{ overflow: "hidden" }}
                        >
                          <AgentDetails agent={agent} onAgentUpdated={handleAgentUpdated} />
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </article>
                );
              })}

              {/* Quick-create row */}
              <Link href="/dashboard/agents/create" className="ruled-row flex items-center gap-3 hover:bg-[var(--row-hover)]">
                <Plus className="icon-sm text-[var(--accent)] shrink-0" />
                <span className="text-sm font-semibold text-[var(--text)]">New Agent</span>
                <span className="text-xs text-[var(--muted)]">Describe what you want in plain words</span>
                <ChevronRight className="icon-xs text-[var(--muted)] ml-auto shrink-0" />
              </Link>
            </div>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
