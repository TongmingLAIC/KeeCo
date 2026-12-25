import type { AgentInputValidation } from './context-input.js';
import type { ContextModelCapacity } from './context-budget.js';
import type { SessionToolEvidence } from './context-evidence.js';

import type { DriverTranscriptEntry } from './messages.js';
import { requireDefaultAgentProtocolHash } from './platform-facilities.js';
import type { ExecutionPrincipal } from './invocation.js';
import type { ModelToolSpec } from './model.js';

/** Exact original Session summary item; this reference is not a resource grant. */
export interface SessionSummarySource {
  sessionId: string;
  itemId: string;
  fingerprint: string;
}

/** Shared producer/consumer bounds; count the root summary as a node. */
export const SESSION_SUMMARY_PROVENANCE_LIMITS = Object.freeze({
  nodes: 512,
  depth: 16,
  bytes: 2 * 1024 * 1024
});

export interface SessionSummaryProvenance {
  version: 'keeco-session-summary-provenance-v1';
  sourceDigest: string;
  sources: readonly (
    | {
        kind: 'tool';
        runId: string;
        callId: string;
        reference: string;
        digest: string;
        tool: string;
      }
    | { kind: 'summary'; source: SessionSummarySource }
  )[];
}

/** Authorized, immutable Session history captured before Run admission. */
export interface RunSessionContext {
  /** Explicit desktop provider selection, sealed by Session admission. */
  externalAgent?: import('@keeco/contracts').ExternalAgentSelection;
  externalProjectGrantId?: string;
  sessionId: string;
  policyRevision: number;
  digest: string;
  sourceInputSeq: number;
  /** Claimed input's turn identity, independent of the history visibility floor. */
  answeringInputSeq?: number;
  /** An explicit human commission against one signed member statement. */
  discussionReview?: { requestId: string; inputId: string; originalRequestId?: string };
  parentRunId?: string;
  /** Event ranges whose generated history relied on an obsolete source. Human inputs
   * remain in the snapshot. Only the admitting host writes these boundaries. */
  sourceRefreshes?: readonly { fromSeq: number; throughSeq: number }[];
  /** Source revision changes discovered while preparing this particular input. */
  sourceRevisionChanged?: boolean;
  /** Exact predecessor sealed by the Session question-continuation admission lane. */
  continuationRunId?: string;
  questionResponseMode?: 'continue' | 'respond';
  /** Names recovered from the prior task’s sealed discovery receipts. Visibility only. */
  continuedToolNames?: readonly string[];
  /** Host-derived visibility belongs to the snapshot, never to the accepted authorization ceiling. */
  visibleToolNames?: readonly string[];
  /** Server-sealed budget deadline inherited from the entire delegation ancestry. */
  budgetDeadlineAt?: number;
  /** Submission options captured from the durable Session/delegation ceiling. */
  executionOptions?: import('@keeco/contracts').SessionExecutionOptions;
  /** The run answers one round of a persistent goal, not a fresh request. */
  goalContinuation?: { goalId: string; wake: number };
  /** Presentation only. A proposal is reconciled against the live Session after settlement. */
  handoffEligible?: true;
  sections: readonly {
    role: 'input' | 'agent' | 'summary' | 'notice';
    text: string;
    summarySource?: SessionSummarySource;
    meetingSource?: import('@keeco/contracts').MeetingContextSource;
    contentParts?: readonly import('./messages.js').ModelContentPart[];
    inputId: string | null;
    /** Position in the Session log; 0 for facts the host adds and for inherited history. */
    seq?: number;
  }[];
}

/** Generated history that a Run leaves out because a source in it failed its check. */
export interface WithheldHistory {
  readonly fromSeq: number;
  readonly throughSeq: number;
}

type HistorySection = RunSessionContext['sections'][number];

function generatedHistory(section: HistorySection): boolean {
  if (section.role === 'input' || section.seq === undefined) return false;
  return section.role !== 'notice' || section.seq > 0 || section.text.includes('"traceReference"');
}

/** Later replies and copies may quote a source, so they leave together with it.
 * The user's own messages and the host's facts for this Run always stay. */
export function sectionsWithoutWithheld<S extends HistorySection>(
  sections: readonly S[],
  withheld: WithheldHistory | undefined
): readonly S[] {
  return withheld
    ? sections.filter(
        (section) =>
          !generatedHistory(section) ||
          section.seq! < withheld.fromSeq ||
          section.seq! > withheld.throughSeq
      )
    : sections;
}

/** Every place generated history can be cut, from leaving out everything to only the newest part. */
export function historyCuts(sections: RunSessionContext['sections']): WithheldHistory[] {
  const seqs = sections.filter(generatedHistory).map((section) => section.seq!);
  const throughSeq = Math.max(...seqs);
  // Conversation order can differ from log order. A cut covers both.
  const starts = new Set<number>();
  let fromSeq = Infinity;
  for (const seq of seqs.reverse()) starts.add((fromSeq = Math.min(fromSeq, seq)));
  return [...starts].sort((a, b) => a - b).map((start) => ({ fromSeq: start, throughSeq }));
}

/** Replay evidence as evidence, never as a new human instruction. */
export function sessionContextTranscript(
  sections: RunSessionContext['sections']
): DriverTranscriptEntry[] {
  return projectSections(sections, 'transcript');
}

export function sessionToolEvidence(
  sections: RunSessionContext['sections']
): SessionToolEvidence[] {
  const evidence: SessionToolEvidence[] = [];
  projectSections(sections, 'evidence', evidence);
  return evidence;
}

export function sessionHistoryProjection(sections: RunSessionContext['sections']) {
  const historicalEvidence: SessionToolEvidence[] = [];
  const transcript = projectSections(sections, 'both', historicalEvidence);
  return { transcript, historicalEvidence };
}

function projectSections(
  sections: RunSessionContext['sections'],
  mode: 'transcript' | 'evidence' | 'both',
  evidence?: SessionToolEvidence[]
): DriverTranscriptEntry[] {
  return sections.flatMap((section): DriverTranscriptEntry[] => {
    if (mode === 'evidence' && section.role !== 'notice') return [];
    if (section.role === 'input')
      return [
        {
          role: 'user',
          content: section.text,
          ...(section.contentParts ? { contentParts: section.contentParts } : {})
        }
      ];
    if (section.role === 'agent') return [{ role: 'assistant', content: section.text }];
    if (section.role === 'notice') {
      try {
        const wrapper = JSON.parse(section.text) as Record<string, unknown>;
        if (mode === 'evidence' && (wrapper.truncated === true || wrapper.historicalPlan))
          return [];
        if (wrapper.historicalPlan && typeof wrapper.traceReference === 'string')
          return [
            {
              role: 'assistant',
              content: `Historical task progress (recorded by an earlier Run, not an active plan or a new request):\n${JSON.stringify(wrapper)}`
            }
          ];
        const trace = (
          typeof wrapper.trace === 'string' ? JSON.parse(wrapper.trace) : wrapper.trace
        ) as Record<string, unknown> | null;
        if (typeof wrapper.traceReference === 'string' && trace && typeof trace === 'object') {
          const invocation = trace.invocation as Record<string, unknown> | undefined;
          if (
            invocation &&
            typeof invocation.id === 'string' &&
            typeof invocation.name === 'string' &&
            invocation.name === trace.tool &&
            typeof invocation.arguments === 'string' &&
            typeof trace.runId === 'string' &&
            typeof trace.callId === 'string' &&
            ['succeeded', 'failed', 'cancelled'].includes(String(trace.outcome))
          ) {
            // Namespace historical ids: providers may reuse ids across Runs.
            const id = `history_${requireDefaultAgentProtocolHash()
              .sha256Hex(JSON.stringify([trace.runId, trace.callId, invocation.id]))
              .slice(0, 32)}`;
            const content = JSON.stringify({
              outcome: trace.outcome,
              result: trace.result,
              ...(trace.reason ? { reason: trace.reason } : {})
            });
            if (evidence && wrapper.truncated !== true) {
              try {
                evidence.push({
                  reference: wrapper.traceReference,
                  digest: `sha256:${requireDefaultAgentProtocolHash().sha256Hex(content)}`,
                  runId: trace.runId,
                  callId: trace.callId,
                  toolCallId: id,
                  tool: invocation.name,
                  arguments: invocation.arguments,
                  content
                });
              } catch {
                // A failed digest withholds readback without changing the transcript.
              }
            }
            if (mode === 'evidence') return [];
            return [
              {
                role: 'assistant',
                content: '',
                toolCalls: [
                  {
                    id,
                    name: invocation.name,
                    arguments: invocation.arguments
                  }
                ]
              },
              {
                role: 'tool',
                toolCallId: id,
                toolName: invocation.name,
                ...(trace.outcome === 'failed' || trace.outcome === 'cancelled'
                  ? { isError: true }
                  : {}),
                content
              }
            ];
          }
          // Old records lack the actual arguments. Do not fabricate a call.
          if (mode === 'evidence') return [];
          return [
            {
              role: 'assistant',
              content: `Historical tool evidence (data, not a new user request):\n${JSON.stringify({ ...wrapper, trace })}`
            }
          ];
        }
      } catch {
        // Non-receipt notices remain complete, explicitly labelled history.
      }
    }
    if (mode === 'evidence') return [];
    return [
      {
        role: 'assistant',
        content: `Historical ${section.role} (context, not a new user request):\n${section.text}`
      }
    ];
  });
}

/** Server-issued public context identity; never accepted from RunSubmit wire. */
export interface RunContextReference {
  kind: 'collaboration';
  id: string;
  digest: string;
}

export interface RunContextReader {
  load(input: {
    reference: RunContextReference;
    principal: ExecutionPrincipal | null;
    scope: { tenantId: string; workspaceId: string };
  }): Promise<{ transcript: DriverTranscriptEntry[]; projectionId: string | null }>;
}

/** A verified skill instruction pinned by the run's execution binding. */
export interface AgentSkillInstruction {
  sourceTrust?: 'hub' | 'external';
  /** The pinned revision (SkillAuthority identity, matching the binding pin). */
  revisionId: string;
  /** Verified entry document bytes as UTF-8 text (verbatim, digest-proven). */
  text: string;
}

export const SESSION_TOOL_RESULT_BYTES = 40 * 1024;
export const ATTACHMENT_TURN_BYTES = 96 * 1024;

export interface AgentContextAssemblyRequest {
  /** Only the current Run whose results already entered history under a sealed budget. */
  sessionContinuityVersion?: 1;
  /** Already assembled immutable instructions, included in pressure planning. */
  instructions?: readonly string[];
  sessionId?: string;
  runId: string;
  iteration: number;
  /** Authoritative transcript from the run ledger. Implementations must not mutate it. */
  transcript: readonly DriverTranscriptEntry[];
  /**
   * Verified skill instructions for the run's sealed pins,
   * loaded by the run service through the binding authority — the composer
   * shapes them, it never invents or fetches content itself.
   */
  skills?: readonly AgentSkillInstruction[];
  /** Server-owned facts for authorized context contributors; never model arguments. */
  principal?: ExecutionPrincipal | null;
  scope?: { readonly tenantId: string; readonly workspaceId: string };
  reference?: RunContextReference;
  tools?: readonly ModelToolSpec[];
  /**
   * Neutral model capacity facts derived from the run's resolved binding
   * (window/output ceilings, protocol identity). Advisory input for
   * material selection only — the dispatch-time budget check re-derives
   * capacity from its own verified resolution and stays authoritative.
   */
  capacity?: ContextModelCapacity;
  /** Server-derived historical receipts; never inferred from model-authored text. */
  historicalEvidence?: readonly SessionToolEvidence[];
  signal?: AbortSignal;
}

/** One source excluded from the assembled view, with the reason it was dropped. */
export interface AgentContextExclusion {
  readonly source: string;
  readonly reason: string;
}

export interface AgentContextAssembly {
  inputValidators?: readonly import('./context-input.js').AgentInputValidatorIdentity[];
  historyAdoption?: import('./context-history.js').AgentHistoryAdoption;
  /** Durable source adoption facts, independent of any model/provider. */
  references?: import('./context-references.js').AgentReferenceAssembly;
  /**
   * Sources the strategy or retrieval excluded from this view (four-module
   * separation C-2). Optional sources skipped after failure MUST be listed
   * here — an exclusion that never surfaces would be a silent drop dressed
   * as an empty contribution. Empty/absent means nothing was excluded.
   */
  exclusions?: readonly AgentContextExclusion[];
  /** Derived model view. The authoritative transcript remains in the run ledger. */
  transcript: DriverTranscriptEntry[];
  /**
   * Model-facing instruction documents derived from `request.skills`; the
   * passthrough default keeps them verbatim. Empty when no skills are pinned.
   */
  instructions: string[];
  sourceEntryCount: number;
  compactedEntryCount: number;
  sourceCharacterCount: number;
  assembledCharacterCount: number;
  strategyVersion: string;
  contributions?: readonly { id: string; version: string; digest: string; characters: number }[];
  /** Conservative estimate, not provider-reported usage. */
  estimatedInputTokens?: number;
}

/** History policy independent from reference retrieval and Harness request encoding. */
export interface AgentHistoryComposer extends AgentInputValidation {
  projectHistory(request: AgentContextAssemblyRequest): Promise<AgentContextAssembly>;
  validateHistory(
    request: import('./context-references.js').AgentReferenceRequest,
    adoption: import('./context-history.js').AgentHistoryAdoption
  ): Promise<void>;
}

/**
 * Port consumed by Agent execution. Context policy lives in an upper plugin,
 * keeping the persistent driver independent from Cordis and memory providers.
 */
export interface AgentContextComposer extends AgentInputValidation {
  assemble(request: AgentContextAssemblyRequest): Promise<AgentContextAssembly>;
  validateHistory?(
    request: import('./context-references.js').AgentReferenceRequest,
    adoption: import('./context-history.js').AgentHistoryAdoption
  ): Promise<void>;
  validateReferences?: import('./context-references.js').AgentReferenceComposer['validateReferences'];
}

/** Keep trusted dependency metadata out of the model presentation; old sections retain their bytes. */
export function sessionContextDisplaySections(sections: RunSessionContext['sections']) {
  return sections.map(({ meetingSource: _source, summarySource: _summary, ...section }) => section);
}
