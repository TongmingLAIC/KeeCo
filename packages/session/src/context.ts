/** Tolerates history written by the retired companion layer. */
function retiredCompanionGreeting(actor: { type: string; authorityCeiling?: unknown }): boolean {
  return (
    actor.type === 'service' &&
    (actor.authorityCeiling as { trigger?: string } | null)?.trigger === 'companion-greeting'
  );
}
/**
 * US06 context snapshots: what one Run's model request is ALLOWED to see and
 * actually PAID for, derived from authorized Product Session facts (contract
 * §6/§7.2). Inputs come from the admission ledger with their adoption
 * evidence; agent turns come from COMMITTED items whose text is read from
 * the run ledger (events record outputLength, never the payload — the ledger
 * stays the only execution authority). History is retained in full; explicitly
 * requested compaction records summaries instead of deleting facts: a compacted range is substituted inside the snapshot only, while the
 * event log and items stay complete for replay and audit.
 */

import { requireDefaultSessionsHash } from './platform-hash.js';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { effectiveRole, SessionError } from './domain.js';
import {
  inheritAudience,
  contentVisible,
  contentSourceInputSeq,
  readingPositionOf,
  type ReadingPosition
} from './policy.js';
import type { SessionItemView } from '@keeco/contracts';
import type { SessionStore, SessionTenantScope } from './ports.js';
import type { SessionAdmissionStore, SessionInputRecord } from './admission.js';
import { SessionItemProjection, type SessionProjectionStore } from './projection.js';
import { sessionItemEvidence } from './item-evidence.js';
export { codingReceiptForCompaction } from './summary-provenance.js';
import { sessionSummaryProvenance, validateSummaryProvenanceBudget } from './summary-provenance.js';
import type { SessionSummarySource, SessionSummaryProvenance } from '@keeco/agent-protocol';

/** Read-only run text from the execution ledger (no second authority). */
export interface ContextRunPort {
  /** Per-build reader: reuse authorized Run reads, never cache across snapshots.
   * Optional calls restrict reads to these exact pairs; [] allows no calls. */
  createContextReader?(
    tenantId: string,
    sessionId: string,
    calls?: readonly { runId: string; callId: string }[]
  ): {
    getMessage(runId: string, callId: string): Promise<string | null>;
    getCall(runId: string, callId: string): Promise<unknown | null>;
  };
  getRun(tenantId: string, runId: string): Promise<{ runId: string; output: string | null } | null>;
  /** Exact committed model reply, never the final output of another call. */
  getMessage?(
    tenantId: string,
    sessionId: string,
    runId: string,
    callId: string
  ): Promise<string | null>;
  /** Tool result read from the existing owner; preview/model records excluded. */
  getCall?(
    tenantId: string,
    sessionId: string,
    runId: string,
    callId: string
  ): Promise<unknown | null>;
}

export type ContextSectionRole = 'input' | 'agent' | 'summary' | 'notice';

export interface ContextSection {
  readonly summarySource?: SessionSummarySource;
  /** Owner-visible attachment references; they do not authorize byte access. */
  readonly attachmentVersionIds?: readonly string[];
  readonly contentParts?: readonly import('@keeco/agent-protocol').ModelContentPart[];
  readonly role: ContextSectionRole;
  readonly sourceItemId: string | null;
  readonly inputId: string | null;
  readonly runId: string | null;
  /** The ledger request/step that adopted this input, when one was recorded. */
  readonly adoptedByRequest: string | null;
  readonly text: string;
  /** Session event seq the section derives from (0 for ledger-derived text). */
  readonly seq: number;
}

export interface ContextBudgets {
  /** Maximum total input characters before the snapshot is refused. */
  readonly inputChars: number;
  /** Maximum total agent characters before the snapshot is refused. */
  readonly agentChars: number;
}

export interface ContextAccounting {
  readonly inherited?: {
    readonly included: number;
    readonly droppedByBudget: number;
    readonly characters: number;
  };
  readonly inputs: { readonly included: number; readonly droppedByBudget: number };
  readonly agent: { readonly included: number; readonly droppedByBudget: number };
  readonly notices: number;
  readonly summaries: number;
  /** Input seqs whose facts a summary now stands in for inside this snapshot. */
  readonly compactedThroughSeq: number;
}

export interface ContextSnapshot {
  readonly sections: readonly ContextSection[];
  readonly digest: string;
  readonly accounting: ContextAccounting;
}

export interface ReadHistoryBudget {
  readonly tools: ReadonlySet<string>;
  readonly maxBytes: number;
}

// A tool exchange is indivisible. Give the newest result of each source a
// chance before spending the remaining space on older pages of that source.
function budgetReadHistory(
  reads: { tool: string; section: ContextSection }[],
  maxBytes: number
): ContextSection[] {
  const sizes = reads.map(({ section }) => utf8ByteLength(JSON.stringify(section)) + 1);
  if (sizes.reduce((sum, size) => sum + size, 2) <= maxBytes) return reads.map((r) => r.section);
  const notice = (omitted: number): ContextSection => ({
    role: 'notice',
    sourceItemId: null,
    inputId: null,
    runId: null,
    adoptedByRequest: null,
    seq: reads.at(-1)!.section.seq,
    text: JSON.stringify({
      omittedHistoricalReads: omitted,
      note: 'Older read results omitted from model input. Do not infer missing entries or totals. If details are needed, request an authorized read.'
    })
  });
  let remaining = maxBytes - utf8ByteLength(JSON.stringify([notice(reads.length)]));
  const seen = new Set<string>();
  const newest: number[] = [],
    older: number[] = [];
  for (let i = reads.length - 1; i >= 0; i--) {
    const { tool } = reads[i]!;
    (seen.has(tool) ? older : newest).push(i);
    seen.add(tool);
  }
  const kept = new Set<number>();
  for (const i of [...newest, ...older]) {
    if (sizes[i]! > remaining) continue;
    remaining -= sizes[i]!;
    kept.add(i);
  }
  return [
    ...reads.flatMap(({ section }, i) => (kept.has(i) ? [section] : [])),
    notice(reads.length - kept.size)
  ];
}

export interface BuildContextOptions {
  /** Admission only. Compaction, audit and fork snapshots retain the original receipts. */
  readonly readHistory?: ReadHistoryBudget;
  readonly position?: ReadingPosition;
  /** Exclude the current prompt and any inputs accepted after it. */
  readonly beforeInputSeq?: number;
  /** Sealed continuation ancestry only. Independent requests inherit no plans. */
  readonly planRunIds?: readonly string[];
  /** Only facts first recorded at or before this event seq (a fork boundary). */
  readonly throughEventSeq?: number;
  /** History visibility of the requesting reader (default: full). */
  readonly historyFromInputSeq?: number;
  /** Reject oversized snapshots without truncating accepted history. */
  readonly budgets?: Partial<ContextBudgets>;
  /**
   * Record the snapshot as a durable `context.snapshot` fact for one run.
   * Idempotent by source event id, so re-deriving a run's context appends
   * nothing new.
   */
  readonly record?: { readonly runId: string };
}

export interface CompactContextInput {
  /** The summary stands in for everything at or below this event seq. */
  readonly throughSeq: number;
  readonly summaryText: string;
  readonly actor: { type: 'human' | 'agent' | 'service'; id: string };
  readonly now: Date;
}

const INCLUDED_INPUT_STATUSES = new Set([
  'accepted',
  'queued',
  'attached',
  'runtime_received',
  'applied',
  'processed',
  // A failed execution does not erase the human request it was carrying.
  'failed'
]);

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (content !== null && typeof content === 'object') {
    const record = content as { text?: unknown };
    if (typeof record.text === 'string') return record.text;
  }
  return '';
};

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

function historyNotice(payload: Record<string, unknown>) {
  const failure = payload.failure as { code?: unknown } | undefined;
  if (payload.lastEventType !== 'run.settled' || failure?.code !== 'unknown_side_effect')
    return canonical(payload);
  // The settlement diagnostic can quote the tool's private error.
  return canonical({
    ...payload,
    failure: {
      code: failure.code,
      message:
        'A previous action may have taken effect. Check the actual state before continuing. Do not repeat an unconfirmed action.'
    }
  });
}

const CONTEXT_ACTOR = { type: 'service' as const, id: 'context-builder' };
/** Inherited text a fork keeps in its session row. */
const FORK_CONTEXT_CHARS = 200_000;

/** What the owners of recorded tool results say about a call. The Session knows no tool of theirs. */
export interface RecordedResultFacts {
  /** The result represents nested reads. Do not replay their individual calls or summarize their contents. */
  aggregatesReads(tool: string): boolean;
  /** Only the status of a failed call may stay in history. */
  withholdsFailure(tool: string): boolean;
  /** The locator kept beside a succeeded receipt. It names a resource and grants nothing. */
  reference(
    tool: string,
    result: Readonly<Record<string, unknown>>
  ): Readonly<Record<string, unknown>> | undefined;
}

export class SessionContextService {
  private readonly store: SessionStore & SessionProjectionStore;
  private readonly admission: SessionAdmissionStore;
  private readonly runs: ContextRunPort;
  private readonly recordedResults: RecordedResultFacts;

  constructor(deps: {
    store: SessionStore & SessionProjectionStore;
    admission: SessionAdmissionStore;
    runs: ContextRunPort;
    recordedResults: RecordedResultFacts;
  }) {
    this.store = deps.store;
    this.admission = deps.admission;
    this.runs = deps.runs;
    this.recordedResults = deps.recordedResults;
  }

  /**
   * Derive one snapshot from authorized facts. Sections are ordered input →
   * agent turn → later inputs (conversation order by seq); summaries
   * substitute the ranges they cover WITHOUT deleting anything durable.
   */
  async buildSnapshot(
    scope: SessionTenantScope,
    sessionId: string,
    options: BuildContextOptions = {}
  ): Promise<ContextSnapshot> {
    const reader = this.runs.createContextReader?.(scope.tenantId, sessionId);
    const historyFrom = options.historyFromInputSeq ?? 0;
    const position = options.position ?? {
      audience: 'members' as const,
      historyFromInputSeq: historyFrom
    };
    // Resolve the newest visible summary before materializing history. A
    // restricted member must never use an owner's private summary as anchor.
    const candidates = await this.store.listItems(scope, sessionId, {
      compactedOnly: true,
      beforeSeq:
        options.throughEventSeq === undefined
          ? Number.MAX_SAFE_INTEGER
          : options.throughEventSeq + 1,
      limit: 64
    });
    const anchor = candidates.find((item) => {
      const payload = this.payloadOf(item);
      return (
        payload.compacted === true &&
        Number.isSafeInteger(payload.throughSeq) &&
        Number(payload.throughSeq) >= 0 &&
        contentVisible(position, item.audience, contentSourceInputSeq(item.payload)) &&
        (options.beforeInputSeq === undefined ||
          typeof payload.createdAtInputSeq !== 'number' ||
          payload.createdAtInputSeq < options.beforeInputSeq)
      );
    });
    const afterEventSeq = anchor ? Number(this.payloadOf(anchor).throughSeq) : undefined;
    const inputs = await this.loadInputs(
      scope,
      sessionId,
      afterEventSeq,
      position.historyFromInputSeq
    );
    const allItems = await this.loadItems(scope, sessionId, afterEventSeq);
    if (anchor && !allItems.some((item) => item.itemId === anchor.itemId)) allItems.push(anchor);
    const items = allItems.filter((item) => {
      const sourceInputSeq = contentSourceInputSeq(item.payload);
      const answeringInputSeq = this.payloadOf(item).answeringInputSeq;
      return (
        contentVisible(position, item.audience, sourceInputSeq) &&
        (options.beforeInputSeq === undefined ||
          (typeof answeringInputSeq === 'number' ? answeringInputSeq : sourceInputSeq) === null ||
          Number(answeringInputSeq ?? sourceInputSeq) < options.beforeInputSeq) &&
        (options.throughEventSeq === undefined || this.seqOfItem(item) <= options.throughEventSeq)
      );
    });
    const historicalTime = (item: SessionItemView): string | null => {
      const payload = this.payloadOf(item);
      return payload.historical === true && typeof payload.historicalAt === 'string'
        ? payload.historicalAt
        : null;
    };
    const conversationOrder = (a: SessionItemView, b: SessionItemView): number => {
      const aTime = historicalTime(a),
        bTime = historicalTime(b);
      if (aTime && bTime)
        return aTime.localeCompare(bTime) || this.seqOfItem(a) - this.seqOfItem(b);
      if (aTime || bTime) return aTime ? -1 : 1;
      const startA = this.payloadOf(a).timelineAt,
        startB = this.payloadOf(b).timelineAt;
      return (
        (typeof startA === 'string' && typeof startB === 'string'
          ? startA.localeCompare(startB)
          : 0) || this.seqOfItem(a) - this.seqOfItem(b)
      );
    };
    // Summaries first: the newest compaction bounds what raw history the
    // snapshot still spells out. Older facts remain in the log untouched.
    const compactions = items
      .filter((item) => this.payloadOf(item).compacted === true)
      .filter(
        (item) =>
          options.beforeInputSeq === undefined ||
          typeof this.payloadOf(item).createdAtInputSeq !== 'number' ||
          Number(this.payloadOf(item).createdAtInputSeq) < options.beforeInputSeq
      )
      .sort((a, b) => this.throughOf(b) - this.throughOf(a));
    const activeSummary = compactions[0];
    const compactedThroughSeq = activeSummary
      ? Number(this.payloadOf(activeSummary).throughSeq)
      : -1;

    const summarySections: ContextSection[] = activeSummary
      ? [
          {
            role: 'summary' as const,
            sourceItemId: activeSummary.itemId,
            inputId: null,
            runId: null,
            adoptedByRequest: null,
            text: String(this.payloadOf(activeSummary).summary ?? ''),
            summarySource: {
              sessionId,
              itemId: activeSummary.itemId,
              fingerprint: sessionItemEvidence(activeSummary).fingerprint
            },
            seq: compactedThroughSeq
          }
        ]
      : [];

    // Event-seq position of every item — the ordering key that puts inputs and
    // agent turns in true conversation order (inputSeq is an admission
    // counter, NOT an event seq; compaction bounds are event seqs).
    const itemSeq = new Map<string, number>();
    for (const item of items) itemSeq.set(item.itemId, this.seqOfItem(item));

    // Inputs: conversation order, grant-filtered, every entry is retained in full. Steers enter
    // only when a run demonstrably adopted them — claim evidence, not intent.
    const visibleInputs = inputs.filter(
      (input) =>
        !retiredCompanionGreeting({
          type: input.actorType,
          authorityCeiling: input.authorityCeiling
        }) &&
        input.inputSeq >= position.historyFromInputSeq &&
        (options.throughEventSeq === undefined || itemSeq.has(`input:${input.id}`)) &&
        (options.beforeInputSeq === undefined ||
          (input.inputSeq < options.beforeInputSeq &&
            ['runtime_received', 'applied', 'processed', 'failed'].includes(input.status))) &&
        INCLUDED_INPUT_STATUSES.has(input.status) &&
        (input.kind === 'advance' ||
          input.kind === 'queue' ||
          (input.kind === 'steer' &&
            (input.claim as { adoptedByRun?: unknown } | null)?.adoptedByRun != null))
    );
    const eligibleInputs = visibleInputs
      .map((input) => ({ input, seq: itemSeq.get(`input:${input.id}`) ?? 0 }))
      .filter((entry) => entry.seq > compactedThroughSeq)
      .sort((a, b) => a.seq - b.seq);
    const keptEntries: { input: SessionInputRecord; seq: number }[] = [];
    for (let index = eligibleInputs.length - 1; index >= 0; index--) {
      const entry = eligibleInputs[index];
      if (entry === undefined) continue;
      keptEntries.push(entry);
    }
    keptEntries.reverse();
    const inputSections: ContextSection[] = keptEntries.map(({ input, seq }) => {
      const claim = input.claim as { requestRef?: string } | null;
      const meetingOperation =
        input.actorType === 'service' && input.actorId === 'meeting-organizer';
      return {
        role: meetingOperation ? ('notice' as const) : ('input' as const),
        sourceItemId: `input:${input.id}`,
        inputId: input.id,
        runId: input.targetRunId,
        adoptedByRequest: claim?.requestRef ?? null,
        text: meetingOperation ? JSON.stringify(input.content) : textOf(input.content),
        ...(input.attachmentVersionIds.length
          ? { attachmentVersionIds: [...input.attachmentVersionIds] }
          : {}),
        seq
      };
    });
    // Imported records are immutable facts, never revived queued inputs.
    // They still supply real conversation context to authorized readers.
    const historicalInputs = items
      .filter(
        (item) =>
          item.kind === 'user_message' &&
          historicalTime(item) &&
          this.seqOfItem(item) > compactedThroughSeq
      )
      .sort(conversationOrder);
    for (let index = historicalInputs.length - 1; index >= 0; index--) {
      const item = historicalInputs[index]!;
      const payload = this.payloadOf(item);
      const text = typeof payload.text === 'string' ? payload.text : '';
      if (!text) continue;
      inputSections.unshift({
        role: 'input',
        sourceItemId: item.itemId,
        inputId: null,
        runId: null,
        adoptedByRequest: null,
        text,
        seq: this.seqOfItem(item)
      });
    }

    // Agent turns: committed items only, with complete text from the ledger.
    const agentRunHasMessages = new Set(
      items
        .filter(
          (item) => item.kind === 'agent_message' && typeof this.payloadOf(item).callId === 'string'
        )
        .map((item) => String(this.payloadOf(item).runId))
    );
    const agentItems = items
      .filter((item) => item.kind === 'agent_message')
      .filter((item) => this.payloadOf(item).interrupted !== true)
      .filter((item) => {
        const payload = this.payloadOf(item);
        return (
          typeof payload.callId === 'string' || !agentRunHasMessages.has(String(payload.runId))
        );
      })
      .filter((item) => this.seqOfItem(item) > compactedThroughSeq)
      .sort(conversationOrder);
    const agentSections: ContextSection[] = [];
    for (let index = agentItems.length - 1; index >= 0; index--) {
      const item = agentItems[index];
      if (item === undefined) continue;
      const runId =
        typeof this.payloadOf(item).runId === 'string'
          ? (this.payloadOf(item).runId as string)
          : null;
      const payload = this.payloadOf(item);
      const run =
        runId !== null && typeof payload.callId !== 'string'
          ? await this.runs.getRun(scope.tenantId, runId)
          : null;
      const text =
        typeof payload.callId === 'string' && runId !== null
          ? ((await (reader
              ? reader.getMessage(runId, payload.callId)
              : this.runs.getMessage?.(scope.tenantId, sessionId, runId, payload.callId))) ?? '')
          : historicalTime(item) && typeof payload.text === 'string'
            ? payload.text
            : (run?.output ?? '');
      if (!text) continue;
      agentSections.unshift({
        role: 'agent' as const,
        sourceItemId: item.itemId,
        inputId: null,
        runId,
        adoptedByRequest: null,
        text,
        seq: this.seqOfItem(item)
      });
    }

    // Notices: latest first, complete content, summaries excluded (they are
    // already first-class sections above).
    const noticeItems = items
      .filter((item) => item.kind === 'notice' && this.payloadOf(item).compacted !== true)
      .filter((item) => this.seqOfItem(item) > compactedThroughSeq)
      .sort((a, b) => this.throughOf(b) - this.throughOf(a));
    const noticeSections: ContextSection[] = noticeItems.map((item) => ({
      role: 'notice' as const,
      sourceItemId: item.itemId,
      inputId: null,
      runId: null,
      adoptedByRequest: null,
      text: historyNotice(this.payloadOf(item)),
      seq: this.throughOf(item)
    }));
    // A question yields its Run. The next Run still needs the completed tool
    // evidence from before that question, rather than starting from messages
    // alone. These complete receipts remain explicitly trace data, not new
    // instructions or new execution grants.
    const callKey = (item: (typeof items)[number], callId = this.payloadOf(item).callId) =>
      `${String(this.payloadOf(item).runId)} ${String(callId)}`;
    const nestedReadParents = new Set(
      items
        .filter(
          (item) =>
            item.kind === 'call' &&
            this.recordedResults.aggregatesReads(String(this.payloadOf(item).tool))
        )
        .map((item) => callKey(item))
    );
    const nestedRead = (item: (typeof items)[number]) => {
      const outer = /^(.+)\.\d+$/.exec(String(this.payloadOf(item).callId))?.[1];
      return outer !== undefined && nestedReadParents.has(callKey(item, outer));
    };
    const callItems = items
      .filter(
        (item) =>
          item.kind === 'call' &&
          !item.parentItemId &&
          !nestedRead(item) &&
          this.payloadOf(item).kind !== 'model' &&
          // Keep plans as historical progress and result pages as source
          // evidence. Other run-local control tools stay excluded.
          (!String(this.payloadOf(item).tool).startsWith('agent.') ||
            ['agent.plan', 'agent.finish', 'agent.result'].includes(
              String(this.payloadOf(item).tool)
            )) &&
          this.seqOfItem(item) > compactedThroughSeq
      )
      .sort(conversationOrder);
    const reads: { tool: string; section: ContextSection }[] = [];
    const historicalPlans = new Map<string, ContextSection>();
    for (const item of callItems) {
      const payload = this.payloadOf(item);
      if (typeof payload.runId !== 'string' || typeof payload.callId !== 'string') continue;
      if (
        ['agent.plan', 'agent.finish'].includes(String(payload.tool)) &&
        !options.planRunIds?.includes(payload.runId)
      )
        continue;
      const trace = await (reader
        ? reader.getCall(payload.runId, payload.callId)
        : this.runs.getCall?.(scope.tenantId, sessionId, payload.runId, payload.callId));
      if (trace == null) continue;
      // Preserve the actual saved file locator and filename together even
      // alongside the complete tool receipt. This
      // is tool receipt data, never an assistant claim or an access grant.
      const facts = trace as {
        tool?: unknown;
        outcome?: unknown;
        result?: unknown;
        priorEffectUnconfirmed?: unknown;
        reviewedEffect?: unknown;
        notDispatched?: unknown;
      };
      const result =
        facts && typeof facts.result === 'object' && facts.result !== null
          ? (facts.result as Record<string, unknown>)
          : null;
      if (facts.tool === 'agent.plan' || facts.tool === 'agent.finish') {
        // Native receipts wrap the returned value, legacy receipts do not.
        const value = result?.value ?? result;
        const steps = (value as { steps?: unknown } | null)?.steps;
        if (
          facts.outcome === 'succeeded' &&
          Array.isArray(steps) &&
          steps.length > 0 &&
          steps.every(
            (step: unknown) =>
              step !== null &&
              typeof step === 'object' &&
              'text' in step &&
              typeof step.text === 'string' &&
              'status' in step &&
              ['pending', 'in_progress', 'completed'].includes(String(step.status))
          )
        )
          historicalPlans.set(payload.runId, {
            role: 'notice',
            sourceItemId: item.itemId,
            inputId: null,
            runId: payload.runId,
            adoptedByRequest: null,
            seq: this.seqOfItem(item),
            text: canonical({
              historicalPlan: { runId: payload.runId, callId: payload.callId, steps },
              traceReference: item.itemId
            })
          });
        continue;
      }
      const tool = typeof facts.tool === 'string' ? facts.tool : undefined;
      const reference =
        tool !== undefined && facts.outcome === 'succeeded' && result
          ? this.recordedResults.reference(tool, result)
          : undefined;
      // Unsuccessful resource calls have no readable result. Carry only their
      // status; arguments and error payloads must not become unverified history.
      const refused = facts.priorEffectUnconfirmed === true;
      const statusOnly =
        refused ||
        facts.outcome === 'external-unknown' ||
        (tool !== undefined &&
          (facts.outcome === 'failed' || facts.outcome === 'cancelled') &&
          (['agent.result', 'session.evidence.read'].includes(tool) ||
            this.recordedResults.withholdsFailure(tool)));
      const receipt: ContextSection = {
        role: 'notice',
        sourceItemId: item.itemId,
        inputId: null,
        runId: payload.runId,
        adoptedByRequest: null,
        seq: this.seqOfItem(item),
        // Evidence digests cover the original ledger result encoding. Sorting
        // nested result keys here would produce a different digest when the
        // summary reader later hydrates that same receipt from its owner.
        text: JSON.stringify(
          statusOnly
            ? {
                tool,
                outcome: facts.outcome,
                callId: payload.callId,
                ...(facts.reviewedEffect
                  ? {
                      reviewedEffect: facts.reviewedEffect,
                      ...(facts.notDispatched ? { notDispatched: true } : {})
                    }
                  : {}),
                ...(refused ? { notDispatched: true, priorEffectUnconfirmed: true } : {})
              }
            : {
                traceReference: item.itemId,
                ...reference,
                ...(nestedReadParents.has(callKey(item)) ? { nestedReads: true } : {}),
                trace,
                truncated: false
              }
        )
      };
      const value = result?.value ?? result;
      const status =
        value && typeof value === 'object' && 'status' in value ? value.status : undefined;
      if (
        options.readHistory &&
        tool !== undefined &&
        options.readHistory.tools.has(tool) &&
        facts.outcome === 'succeeded' &&
        !reference &&
        result?.isError !== true &&
        (status === undefined || status === 'completed')
      ) {
        reads.push({ tool, section: receipt });
      } else noticeSections.push(receipt);
    }
    if (reads.length && options.readHistory) {
      const { maxBytes } = options.readHistory;
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024)
        throw new SessionError('invalid_request', 'Invalid read history budget');
      noticeSections.push(...budgetReadHistory(reads, maxBytes));
    }
    noticeSections.push(...historicalPlans.values());
    noticeSections.sort((a, b) => a.seq - b.seq);

    // A fork owns an explicit snapshot at its origin (event 0 / input floor
    // 1). Restricted later members never inherit it; compaction substitutes
    // it just like any other old fact. Keep all inherited sections.
    const origin = await this.store.getSession(scope, sessionId);
    const inherited =
      compactedThroughSeq < 0 && contentVisible(position, 'members', 1)
        ? (origin?.forkOrigin?.context ?? origin?.importOrigin?.context ?? [])
        : [];
    const inheritedSections: ContextSection[] = [];
    let inheritedChars = 0;
    for (let index = inherited.length - 1; index >= 0; index--) {
      const section = inherited[index]!;
      const { summarySource, attachmentVersionIds, ...rest } = {
        attachmentVersionIds: undefined,
        ...section
      };
      inheritedSections.unshift({
        ...rest,
        ...(summarySource ? { summarySource: { ...summarySource } } : {}),
        ...(attachmentVersionIds ? { attachmentVersionIds: [...attachmentVersionIds] } : {}),
        sourceItemId: null,
        runId: null,
        adoptedByRequest: null,
        seq: 0
      });
      inheritedChars += section.text.length;
    }
    const itemById = new Map(items.map((item) => [item.itemId, item]));
    const sections = [
      ...inheritedSections,
      ...summarySections,
      ...inputSections,
      ...agentSections,
      ...noticeSections
    ].sort((a, b) => {
      const aItem = a.sourceItemId ? itemById.get(a.sourceItemId) : undefined;
      const bItem = b.sourceItemId ? itemById.get(b.sourceItemId) : undefined;
      const aTime = aItem ? historicalTime(aItem) : null;
      const bTime = bItem ? historicalTime(bItem) : null;
      const aRank = a.sourceItemId === null || a.role === 'summary' ? 0 : aTime ? 1 : 2;
      const bRank = b.sourceItemId === null || b.role === 'summary' ? 0 : bTime ? 1 : 2;
      if (aRank !== bRank) return aRank - bRank;
      if (aTime && bTime) return aTime.localeCompare(bTime) || a.seq - b.seq;
      return aItem && bItem ? conversationOrder(aItem, bItem) : a.seq - b.seq;
    });
    const snapshot: ContextSnapshot = {
      sections,
      digest: requireDefaultSessionsHash().sha256Hex(canonical(sections)),
      accounting: {
        inherited: {
          included: inheritedSections.length,
          droppedByBudget: inherited.length - inheritedSections.length,
          characters: inheritedChars
        },
        inputs: {
          included: inputSections.length,
          droppedByBudget: 0
        },
        agent: {
          included: agentSections.length,
          droppedByBudget: 0
        },
        notices: noticeSections.length,
        summaries: summarySections.length,
        compactedThroughSeq
      }
    };
    // Never silently truncate authoritative history. Explicit rejection asks
    // the caller to compact or narrow the view while durable facts stay intact.
    const inputChars = sections
      .filter((s) => s.role === 'input')
      .reduce((sum, s) => sum + s.text.length, 0);
    const agentChars = sections
      .filter((s) => s.role === 'agent')
      .reduce((sum, s) => sum + s.text.length, 0);
    if (
      inputChars > (options.budgets?.inputChars ?? 8 * 1024 * 1024) ||
      agentChars > (options.budgets?.agentChars ?? 8 * 1024 * 1024) ||
      utf8ByteLength(canonical(sections)) > 16 * 1024 * 1024
    )
      throw new SessionError(
        'invalid_request',
        '会话上下文超过资源预算，请先压缩历史或缩小读取范围。'
      );
    if (options.record !== undefined) {
      await this.store.appendEvents(scope, sessionId, [
        {
          eventId: `context:${options.record.runId}:snapshot`,
          type: 'context.snapshot',
          source: {
            kind: 'session',
            id: sessionId,
            eventId: `context:${options.record.runId}:snapshot`
          },
          actor: CONTEXT_ACTOR,
          cause: { runId: options.record.runId },
          payload: {
            runId: options.record.runId,
            digest: snapshot.digest,
            accounting: snapshot.accounting
          },
          occurredAt: new Date()
        }
      ]);
    }
    return snapshot;
  }

  /**
   * The context a fork carries when it starts at one turn: `after` keeps the
   * turn (its input, steps and reply), `before` stops right before its input
   * so the message can be written again. The boundary is derived from
   * recorded facts, never from a client cursor. Null when the input does not
   * exist or the reader cannot see it.
   */
  async forkContext(
    scope: SessionTenantScope,
    sessionId: string,
    position: ReadingPosition,
    at: { inputSeq: number; placement: 'after' | 'before' }
  ): Promise<{
    throughSeq: number;
    context: Pick<ContextSection, 'role' | 'text' | 'inputId' | 'summarySource'>[];
  } | null> {
    if (!contentVisible(position, 'members', at.inputSeq)) return null;
    const inputs = await this.loadInputs(scope, sessionId, undefined, position.historyFromInputSeq);
    const input = inputs.find((entry) => entry.inputSeq === at.inputSeq);
    if (!input) return null;
    const items = await this.loadItems(scope, sessionId);
    const firstSeqOf = (inputId: string): number | undefined => {
      const item = items.find((entry) => entry.itemId === `input:${inputId}`);
      return item ? this.seqOfItem(item) : undefined;
    };
    const inputSeqAt = firstSeqOf(input.id);
    if (inputSeqAt === undefined) return null;
    let throughSeq: number;
    if (at.placement === 'before') {
      throughSeq = Math.max(0, inputSeqAt - 1);
    } else {
      const turn = items
        .filter((item) => this.payloadOf(item).answeringInputSeq === at.inputSeq)
        .map((item) => this.throughOf(item));
      throughSeq = Math.max(inputSeqAt, ...turn);
      // Settlement, including replies after a queued next input, is the
      // authoritative end of this turn. Event seq and input seq are distinct.
      let afterSeq = -1;
      for (;;) {
        const page = await this.store.listEvents(scope, sessionId, { afterSeq, limit: 1000 });
        for (const event of page.events) {
          const payload = event.payload as { answeringInputSeq?: number; runId?: string };
          const claim = input.claim as { claimedByRun?: string } | null;
          if (
            event.type === 'run.settled' &&
            (payload.answeringInputSeq === at.inputSeq || payload.runId === claim?.claimedByRun)
          )
            throughSeq = Math.max(throughSeq, event.seq);
        }
        if (page.events.length < 1000) break;
        afterSeq = page.events[page.events.length - 1]!.seq;
      }
    }
    const snapshot = await this.buildSnapshot(scope, sessionId, {
      position,
      beforeInputSeq: at.placement === 'after' ? at.inputSeq + 1 : at.inputSeq,
      throughEventSeq: throughSeq
    });
    // Newest sections win when an old conversation outgrows one session row.
    const context: Pick<ContextSection, 'role' | 'text' | 'inputId' | 'summarySource'>[] = [];
    let characters = 0;
    for (let index = snapshot.sections.length - 1; index >= 0; index--) {
      const section = snapshot.sections[index]!;
      characters += section.text.length;
      if (characters > FORK_CONTEXT_CHARS && context.length) break;
      context.unshift({
        role: section.role,
        text: section.text,
        inputId: section.inputId,
        ...(section.summarySource ? { summarySource: { ...section.summarySource } } : {})
      });
    }
    return { throughSeq, context };
  }

  /**
   * Record a compaction: the summary becomes a durable fact (event + notice
   * item via the item projection) covering everything through `throughSeq`.
   * Nothing is deleted — the log, the items and every grant keep working;
   * only future snapshots substitute the summary for the covered range.
   */
  async compact(
    scope: SessionTenantScope,
    sessionId: string,
    input: CompactContextInput
  ): Promise<{ eventId: string }> {
    return this.recordCompaction(scope, sessionId, input);
  }

  /** Host-only automatic summary of a freshly revalidated members-visible snapshot. */
  async compactAutomatically(
    scope: SessionTenantScope,
    sessionId: string,
    input: CompactContextInput & {
      sourceDigest: string;
      beforeInputSeq: number;
      audience?: 'members' | 'owner';
      trigger?: 'manual';
      modelId: string;
      planRunIds?: readonly string[];
    }
  ): Promise<{ eventId: string }> {
    const session = await this.store.getSession(scope, sessionId);
    const members = await this.store.listMemberships(scope, sessionId);
    const position =
      session && readingPositionOf(session, members, input.actor.type, input.actor.id);
    if (!position || position.historyFromInputSeq > 1)
      throw new SessionError('permission_denied', '自动压缩需要完整历史访问权限。');
    const snapshot = await this.buildSnapshot(scope, sessionId, {
      position: { ...position, audience: input.audience ?? 'members' },
      beforeInputSeq: input.beforeInputSeq,
      ...(input.planRunIds ? { planRunIds: input.planRunIds } : {})
    });
    if (snapshot.digest !== input.sourceDigest)
      throw new SessionError('invalid_request', '压缩期间会话上下文已改变，请重试。');
    return this.recordCompaction(scope, sessionId, input, {
      sourceDigest: input.sourceDigest,
      modelId: input.modelId,
      beforeInputSeq: input.beforeInputSeq,
      audience: input.audience ?? 'members',
      provenance: sessionSummaryProvenance(snapshot, input.throughSeq),
      ...(input.trigger ? { trigger: input.trigger } : {})
    });
  }

  private async recordCompaction(
    scope: SessionTenantScope,
    sessionId: string,
    input: CompactContextInput,
    automatic?: {
      sourceDigest: string;
      modelId: string;
      beforeInputSeq: number;
      audience: 'members' | 'owner';
      trigger?: 'manual';
      provenance: SessionSummaryProvenance;
    }
  ): Promise<{ eventId: string }> {
    const session = await this.store.getSession(scope, sessionId);
    const members = await this.store.listMemberships(scope, sessionId);
    if (!session || session.lifecycle !== 'open')
      throw new SessionError('session_not_writable', '会话不可写入。');
    if (
      input.actor.type !== 'human' ||
      effectiveRole(members, input.actor.type, input.actor.id) !== 'owner'
    )
      throw new SessionError('permission_denied', '只有会话所有者可以确认会话摘要。');
    if (
      (readingPositionOf(session, members, input.actor.type, input.actor.id)?.historyFromInputSeq ??
        1) > 1
    )
      throw new SessionError('permission_denied', '保存完整会话摘要需要完整历史访问权限。');
    const summaryText = input.summaryText.trim();
    if (!summaryText || summaryText.length > 20_000)
      throw new SessionError('invalid_request', '摘要不能为空且不能超过 20000 字符。');
    const head = await this.store.eventHead(scope, sessionId);
    if (
      !Number.isSafeInteger(input.throughSeq) ||
      input.throughSeq < 0 ||
      input.throughSeq > head
    ) {
      throw new Error('context compaction throughSeq is outside the event log');
    }
    // Compression inherits the strictest covered source audience. Otherwise
    // an owner's private facts could become shared model context via a summary.
    const audiences: Array<'members' | 'editors' | 'owner'> = [];
    let after = -1;
    for (;;) {
      const page = await this.store.listEvents(scope, sessionId, { afterSeq: after, limit: 500 });
      for (const event of page.events) {
        if (event.seq > input.throughSeq) break;
        audiences.push(event.audience ?? 'members');
      }
      if (!page.events.length || page.lastSeq >= input.throughSeq || page.events.length < 500)
        break;
      after = page.lastSeq;
    }
    const audience = automatic?.audience === 'members' ? 'members' : inheritAudience(audiences);
    const digest = requireDefaultSessionsHash().sha256Hex(summaryText).slice(0, 16);
    const eventId = `context:compaction:${input.throughSeq}:${digest}`;
    const payload = {
      summary: summaryText,
      throughSeq: input.throughSeq,
      compacted: true,
      sourceInputSeq: 1,
      createdAtInputSeq: automatic
        ? automatic.beforeInputSeq - 1
        : Math.max(1, session.nextInputSeq - 1),
      ...(automatic
        ? {
            automatic: true,
            sourceDigest: automatic.sourceDigest,
            summaryProvenance: automatic.provenance,
            modelId: automatic.modelId,
            text:
              automatic.trigger === 'manual'
                ? '已由模型总结并压缩会话上下文，原始记录仍可查看。'
                : '已自动压缩较早的会话历史，保留最近对话；原始记录仍可查看。'
          }
        : {})
    };
    if (automatic) {
      const itemId = `compaction:${input.throughSeq}`;
      const previous = (
        await this.store.listItems(scope, sessionId, {
          afterSeq: -1,
          limit: 2,
          itemIds: [itemId]
        })
      )[0];
      const previousPayload = previous ? this.payloadOf(previous) : {};
      // Reserve maximum safe counter widths for the event/projection that is
      // about to be persisted. All other fields match the original item fold.
      await validateSummaryProvenanceBudget(
        {
          itemId,
          sessionId,
          kind: 'notice',
          parentItemId: null,
          audience,
          revision: Number.MAX_SAFE_INTEGER,
          throughCursor: String(Number.MAX_SAFE_INTEGER),
          payload: {
            ...previousPayload,
            ...payload,
            lastEventType: 'context.compacted',
            timelineAt: previousPayload.timelineAt ?? input.now.toISOString(),
            firstSeq: previousPayload.firstSeq ?? String(Number.MAX_SAFE_INTEGER)
          }
        },
        async (source) => {
          const items = await this.store.listItems(scope, sessionId, {
            afterSeq: -1,
            limit: 2,
            itemIds: [source.itemId]
          });
          return items.length === 1 ? items[0] : undefined;
        }
      );
    }
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId,
        type: 'context.compacted',
        audience,
        source: { kind: 'session', id: sessionId, eventId },
        actor: automatic ? CONTEXT_ACTOR : input.actor,
        itemId: `compaction:${input.throughSeq}`,
        payload,
        occurredAt: input.now
      }
    ]);
    // Confirmation is complete only when the next submission can read the
    // summary, even if the background scheduler has not run yet.
    await new SessionItemProjection({ store: this.store }).advance(scope, sessionId);
    return { eventId };
  }

  // ---- small accessors keeping the record shapes out of the algorithm ----

  private async loadInputs(
    scope: SessionTenantScope,
    sessionId: string,
    afterEventSeq?: number,
    historyFromInputSeq?: number
  ): Promise<SessionInputRecord[]> {
    const inputs: SessionInputRecord[] = [];
    let afterInput = 0;
    let bytes = 0;
    for (;;) {
      const page = await this.admission.listInputs(scope, sessionId, {
        afterSeq: afterInput,
        ...(afterEventSeq === undefined ? {} : { afterEventSeq }),
        ...(historyFromInputSeq ? { historyFromInputSeq } : {}),
        limit: 1000,
        // A conversation projection reads only `trigger` off the ceiling so a
        // retired companion greeting is not replayed as a user turn; every other consumer of these rows
        // ignores it. The full ceiling embeds `executionBinding.tools`, which
        // for a broad catalog is ~250 KiB per input — the whole session then
        // exceeds the owner's 16 MiB per-result budget and every delivery
        // fails with `sqlite_result_limit`. Detail projects just the four
        // fields conversation views need, keeping the read well inside it.
        withDetailCeiling: true
      });
      bytes += utf8ByteLength(canonical(page));
      inputs.push(...page);
      if (inputs.length > 10_000 || bytes > 16 * 1024 * 1024)
        throw new SessionError('invalid_request', '会话历史超过读取预算，请先压缩历史。');
      if (page.length < 1000) break;
      afterInput = page[page.length - 1]!.inputSeq;
    }
    return inputs;
  }

  private async loadItems(
    scope: SessionTenantScope,
    sessionId: string,
    afterEventSeq?: number
  ): Promise<SessionItemView[]> {
    const items: SessionItemView[] = [];
    // -1 is the store's from-the-start sentinel (both twins filter
    // through_seq > afterSeq): starting at 0 would drop an item folded from
    // event seq 0 — a bare-fixture session's first item.
    let afterItem = afterEventSeq ?? -1;
    let bytes = 0;
    for (;;) {
      const page = await this.store.listItems(scope, sessionId, {
        afterSeq: afterItem,
        limit: 1000
      });
      bytes += utf8ByteLength(canonical(page));
      items.push(...page);
      if (items.length > 10_000 || bytes > 16 * 1024 * 1024)
        throw new SessionError('invalid_request', '会话投影超过读取预算，请先压缩历史。');
      if (page.length < 1000) break;
      afterItem = this.throughOf(page[page.length - 1]!);
    }
    return items;
  }

  private payloadOf(item: SessionItemView): Record<string, unknown> {
    const payload = item.payload;
    return payload !== null && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};
  }

  /** The event seq an item was last folded through (its ordering key). */
  private throughOf(item: SessionItemView): number {
    const cursor = item.throughCursor;
    const seq = Number.parseInt(cursor, 10);
    return Number.isFinite(seq) ? seq : 0;
  }

  private seqOfItem(item: SessionItemView): number {
    const first = Number(this.payloadOf(item).firstSeq);
    return Number.isFinite(first) ? first : this.throughOf(item);
  }
}
