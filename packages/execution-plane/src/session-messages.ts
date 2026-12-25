import type { CallCorrelationRecord, RunLedgerPort } from '@keeco/harness';
import type { SessionStore } from '@keeco/session/portable';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import {
  readNativeFinalization,
  readRunSession,
  type CallRecord,
  type RunStore,
  type SessionModelDelta
} from '@keeco/agent-runtime';
import type { SessionPreviewFrame } from '@keeco/contracts';
import { creatorModelReceipt } from '@keeco/plugins/composition/libraries/authoring/creator-receipt';

/**
 * A model dispatch owns its reply. Run settlement never replaces it with
 * the last reply of a different dispatch in the same execution.
 *
 * Host-neutral: every host reads its ledger through
 * `SessionMessageEvidenceSource` over its engine and its `RunLedgerPort`.
 */

/** One legacy `agent_calls` row, in the shape the message readers expect. */
export type SessionMessageLegacyCall = Pick<
  CallRecord,
  'kind' | 'status' | 'result' | 'error' | 'input'
> & {
  id: string;
  runId?: string;
  capabilityId: string;
  createdAt: Date;
  updatedAt: Date;
};

export interface SessionMessageRunCandidate {
  runId: string;
  runRole: string;
  sourceInputSeq?: number;
  answeringInputSeq?: number;
}

/** Read-only ledger evidence. It never writes and never mutates run state. */
export interface SessionMessageEvidenceSource {
  /** Run ids among `runIds` that are bound to this tenant/session and are not children. */
  boundRunIds(
    scope: { tenantId: string },
    sessionId: string,
    runIds: readonly string[]
  ): Promise<string[]>;
  loadLegacyCalls(runId: string, callIds?: readonly string[]): Promise<SessionMessageLegacyCall[]>;
  loadLegacyCallsBatch(
    pairs: readonly { runId: string; callId: string }[]
  ): Promise<SessionMessageLegacyCall[]>;
  /** Non-child runs with an unprojected completed/terminal model call, ordered by run id. */
  runsAwaitingProjection(
    scope: { tenantId: string },
    sessionId: string,
    afterId: string,
    limit: number
  ): Promise<SessionMessageRunCandidate[]>;
  /** Terminal model calls for one run (legacy path). */
  terminalModelCalls(runId: string): Promise<SessionMessageLegacyCall[]>;
}

const LEGACY_CALL_COLUMNS =
  'id, run_id, kind, status, result, error, input, capability_id, created_at, updated_at';

const parseJson = (value: EngineValue | undefined): unknown => {
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
};

/** Tool inputs carry only their call identity; the arguments stay in the ledger. */
const legacyCall = (
  row: Record<string, EngineValue>
): SessionMessageLegacyCall & { runId: string } => {
  const kind = String(row['kind']) as CallRecord['kind'];
  const input = parseJson(row['input']) as Record<string, unknown> | null;
  return {
    id: String(row['id']),
    runId: String(row['run_id']),
    kind,
    status: String(row['status']) as CallRecord['status'],
    result: parseJson(row['result']) as CallRecord['result'],
    error: parseJson(row['error']) as CallRecord['error'],
    input:
      kind === 'tool'
        ? {
            toolCallId: input?.['toolCallId'] ?? null,
            rawArguments: input?.['rawArguments'] ?? null
          }
        : {},
    capabilityId: String(row['capability_id']),
    createdAt: new Date(String(row['created_at'])),
    updatedAt: new Date(String(row['updated_at']))
  };
};

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(',');

/** `agent_runs` / `agent_calls` evidence on any host's engine. */
export class SqlSessionMessageEvidenceSource implements SessionMessageEvidenceSource {
  constructor(private readonly engine: Pick<StorageEngine, 'query'>) {}

  async boundRunIds(
    scope: { tenantId: string },
    sessionId: string,
    runIds: readonly string[]
  ): Promise<string[]> {
    if (!runIds.length) return [];
    const ids = [...new Set(runIds)];
    const bound = await this.engine.query(
      `SELECT id FROM agent_runs WHERE tenant_id=? AND session_id=? AND run_role<>'child'
       AND id IN (${placeholders(ids.length)})`,
      [scope.tenantId, sessionId, ...ids]
    );
    return bound.rows.map((row) => String(row['id']));
  }

  async loadLegacyCalls(
    runId: string,
    callIds?: readonly string[]
  ): Promise<SessionMessageLegacyCall[]> {
    if (callIds?.length === 0) return [];
    const result = await this.engine.query(
      `SELECT ${LEGACY_CALL_COLUMNS} FROM agent_calls WHERE run_id=?${
        callIds === undefined ? '' : ` AND id IN (${placeholders(callIds.length)})`
      } ORDER BY created_at, id`,
      [runId, ...(callIds ?? [])]
    );
    return result.rows.map(legacyCall);
  }

  async loadLegacyCallsBatch(
    pairs: readonly { runId: string; callId: string }[]
  ): Promise<SessionMessageLegacyCall[]> {
    if (!pairs.length) return [];
    const requested = new Set(pairs.map((pair) => JSON.stringify([pair.runId, pair.callId])));
    const ids = [...new Set(pairs.map((pair) => pair.callId))];
    const result = await this.engine.query(
      `SELECT ${LEGACY_CALL_COLUMNS} FROM agent_calls WHERE id IN (${placeholders(ids.length)})`,
      ids
    );
    return result.rows
      .map(legacyCall)
      .filter((call) => requested.has(JSON.stringify([call.runId, call.id])));
  }

  async runsAwaitingProjection(
    scope: { tenantId: string },
    sessionId: string,
    afterId: string,
    limit: number
  ): Promise<SessionMessageRunCandidate[]> {
    const page = await this.engine.query(
      `SELECT r.id, r.run_role, r.source_input_seq, r.answering_input_seq
       FROM agent_runs r
       WHERE r.tenant_id=? AND r.session_id=? AND r.id>? AND r.run_role<>'child'
       AND (EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id=r.id
         AND c.dispatch_state='completed' AND c.reply_visible
         AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=r.session_id
           AND e.source_kind='run' AND e.source_id=r.id
           AND e.source_event_id='message:' || r.id || ':' || c.call_id || ':receipt'))
       OR EXISTS (SELECT 1 FROM agent_calls c WHERE c.run_id=r.id AND c.kind='model'
         AND c.status IN ('succeeded','failed','canceled') AND c.reply_visible
         AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=r.session_id
           AND e.source_kind='run' AND e.source_id=r.id
           AND e.source_event_id='message:' || r.id || ':' || c.id || ':receipt')))
       ORDER BY r.id LIMIT ?`,
      [scope.tenantId, sessionId, afterId, limit]
    );
    return page.rows.map((row) => ({
      runId: String(row['id']),
      runRole: String(row['run_role']),
      ...(typeof row['source_input_seq'] === 'number'
        ? { sourceInputSeq: row['source_input_seq'] }
        : {}),
      ...(typeof row['answering_input_seq'] === 'number'
        ? { answeringInputSeq: row['answering_input_seq'] }
        : {})
    }));
  }

  async terminalModelCalls(runId: string): Promise<SessionMessageLegacyCall[]> {
    const legacy = await this.engine.query(
      `SELECT ${LEGACY_CALL_COLUMNS} FROM agent_calls
       WHERE run_id=? AND kind='model' AND status IN ('succeeded','failed','canceled')
       ORDER BY created_at, id`,
      [runId]
    );
    return legacy.rows.map(legacyCall);
  }
}

type MessageLedger = Pick<RunLedgerPort, 'loadCorrelations' | 'loadProgressCorrelations'>;

// Public message projection needs the receipt and request purpose, never the full prompt.
function messageReceipts(ledger: MessageLedger, runId: string, callIds?: readonly string[]) {
  return (
    ledger.loadProgressCorrelations?.(runId, callIds) ?? ledger.loadCorrelations(runId, callIds)
  );
}

function priorEffectRefusal(call: CallCorrelationRecord) {
  return call.intent?.notDispatched === true && call.intent.priorEffectUnconfirmed === true;
}

/** Shared read/recovery adapter for HTTP and worker composition. */
export class SessionModelMessages {
  constructor(
    private readonly evidence: SessionMessageEvidenceSource,
    private readonly ledger: MessageLedger & Pick<RunLedgerPort, 'loadCorrelationsBatch'>,
    private readonly store: SessionStore
  ) {}

  /** Explicit recovery cannot replay tools whose external effect is unknown. */
  async recoverableEffects(runId: string): Promise<boolean> {
    const [native, legacy] = await Promise.all([
      this.ledger.loadCorrelations(runId),
      this.evidence.loadLegacyCalls(runId)
    ]);
    return (
      native.every(
        (call) =>
          call.kind !== 'tool' ||
          call.reviewedEffect === 'applied' ||
          call.reviewedEffect === 'not-applied' ||
          (!priorEffectRefusal(call) &&
            call.dispatchState === 'completed' &&
            !!call.receipt &&
            call.receipt.outcome !== 'external-unknown')
      ) &&
      legacy.every(
        (call) => call.kind !== 'tool' || ['succeeded', 'failed', 'canceled'].includes(call.status)
      )
    );
  }

  /** The lifetime is one context build. Fresh builds observe new receipts and authority. */
  createContextReader(
    tenantId: string,
    sessionId: string,
    calls?: readonly { runId: string; callId: string }[]
  ) {
    return this.createReader(tenantId, sessionId, calls);
  }

  private createReader(
    tenantId: string,
    sessionId: string,
    calls?: readonly { runId: string; callId: string }[]
  ) {
    const selected = calls === undefined ? undefined : new Map<string, Set<string>>();
    for (const call of calls ?? []) {
      const ids = selected!.get(call.runId) ?? new Set<string>();
      ids.add(call.callId);
      selected!.set(call.runId, ids);
    }
    const reads = new Map<
      string,
      Promise<{
        correlations: Map<string, CallCorrelationRecord>;
        legacy: Map<string, SessionMessageLegacyCall>;
      } | null>
    >();
    type Snapshot = {
      correlations: Map<string, CallCorrelationRecord>;
      legacy: Map<string, SessionMessageLegacyCall>;
    };
    let selectedRead: Promise<Map<string, Snapshot>> | undefined;
    const loadSelected = async (): Promise<Map<string, Snapshot>> => {
      const snapshots = new Map<string, Snapshot>();
      const pairs = [...selected!.entries()].flatMap(([runId, ids]) =>
        [...ids].map((callId) => ({ runId, callId }))
      );
      for (let offset = 0; offset < pairs.length; offset += 256) {
        const batch = pairs.slice(offset, offset + 256);
        const bound = await this.evidence.boundRunIds(
          { tenantId },
          sessionId,
          batch.map((call) => call.runId)
        );
        const allowed = new Set(bound);
        const calls = batch.filter((call) => allowed.has(call.runId));
        if (!calls.length) continue;
        const requested = new Set(calls.map((call) => JSON.stringify([call.runId, call.callId])));
        for (const { runId } of calls)
          if (!snapshots.has(runId))
            snapshots.set(runId, { correlations: new Map(), legacy: new Map() });
        const [correlations, legacy] = await Promise.all([
          this.ledger.loadCorrelationsBatch!(calls),
          this.evidence.loadLegacyCallsBatch(calls)
        ]);
        for (const call of correlations) {
          const snapshot = snapshots.get(call.runId);
          if (
            !requested.has(JSON.stringify([call.runId, call.callId])) ||
            !snapshot ||
            snapshot.correlations.has(call.callId)
          )
            throw new Error('session_context_batch_mismatch');
          snapshot.correlations.set(call.callId, call);
        }
        for (const call of legacy) {
          const snapshot = call.runId === undefined ? undefined : snapshots.get(call.runId);
          if (
            call.runId === undefined ||
            !requested.has(JSON.stringify([call.runId, call.id])) ||
            !snapshot ||
            snapshot.legacy.has(call.id)
          )
            throw new Error('session_context_batch_mismatch');
          snapshot.legacy.set(call.id, call);
        }
      }
      return snapshots;
    };
    const load = (runId: string) => {
      const ids = selected?.get(runId);
      if (selected && !ids) return Promise.resolve(null);
      if (selected && this.ledger.loadCorrelationsBatch) {
        selectedRead ??= loadSelected();
        return selectedRead.then((snapshots) => snapshots.get(runId) ?? null);
      }
      let pending = reads.get(runId);
      if (!pending) {
        pending = (async () => {
          const bound = await this.evidence.boundRunIds({ tenantId }, sessionId, [runId]);
          if (!bound.length) return null;
          const [correlations, legacy] = await Promise.all([
            this.ledger.loadCorrelations(runId, ids ? [...ids] : undefined),
            this.evidence.loadLegacyCalls(runId, ids ? [...ids] : undefined)
          ]);
          return {
            correlations: new Map(correlations.map((call) => [call.callId, call])),
            legacy: new Map(legacy.map((call) => [call.id, call]))
          };
        })();
        reads.set(runId, pending);
      }
      return pending;
    };
    return {
      getMessage: async (runId: string, callId: string): Promise<string | null> => {
        if (selected && !selected.get(runId)?.has(callId)) return null;
        const run = await load(runId);
        if (!run) return null;
        const call = run.correlations.get(callId);
        const legacy = run.legacy.get(callId);
        const message = call
          ? readSessionAssistantMessage(call)
          : legacy
            ? readLegacySessionModelMessage(legacy)
            : null;
        return message?.status === 'succeeded' ? message.text : null;
      },
      getCall: async (runId: string, callId: string): Promise<unknown | null> => {
        if (selected && !selected.get(runId)?.has(callId)) return null;
        const run = await load(runId);
        if (!run) return null;
        const call = run.correlations.get(callId);
        // A fenced record is authoritative even when it has no usable receipt.
        if (call) {
          if (call.kind !== 'tool') return null;
          if (call.reviewedEffect)
            return {
              callId,
              runId,
              tool: call.providerOrTool,
              outcome: 'external-unknown',
              reviewedEffect: call.reviewedEffect,
              ...(priorEffectRefusal(call) ? { notDispatched: true } : {})
            };
          if (priorEffectRefusal(call))
            return {
              callId,
              runId,
              tool: call.providerOrTool,
              outcome: call.receipt?.outcome,
              notDispatched: true,
              priorEffectUnconfirmed: true
            };
          if (
            call.dispatchState === 'external-unknown' ||
            call.receipt?.outcome === 'external-unknown'
          )
            return { callId, runId, tool: call.providerOrTool, outcome: 'external-unknown' };
          if (call.dispatchState !== 'completed' || !call.receipt) return null;
          return {
            callId,
            runId,
            tool: call.providerOrTool,
            outcome: call.receipt.outcome,
            result: creatorModelReceipt(call.providerOrTool, call.receipt.result),
            reason: call.receipt.reason ?? null,
            receiptRecordedAt: call.receiptRecordedAt,
            ...(call.intent
              ? {
                  invocation: {
                    id: call.runtimeCallId ?? call.callId,
                    name: call.providerOrTool,
                    arguments: JSON.stringify(call.intent.arguments)
                  }
                }
              : {})
          };
        }
        const legacy = run.legacy.get(callId);
        if (
          !legacy ||
          legacy.kind !== 'tool' ||
          !['succeeded', 'failed', 'canceled'].includes(legacy.status)
        )
          return null;
        return {
          callId,
          runId,
          tool: legacy.capabilityId,
          outcome: legacy.status === 'canceled' ? 'cancelled' : legacy.status,
          result: creatorModelReceipt(legacy.capabilityId, legacy.result),
          reason: legacy.error?.message ?? null,
          receiptRecordedAt: legacy.updatedAt.toISOString(),
          ...(typeof legacy.input.toolCallId === 'string' &&
          typeof legacy.input.rawArguments === 'string'
            ? {
                invocation: {
                  id: legacy.input.toolCallId,
                  name: legacy.capabilityId,
                  arguments: legacy.input.rawArguments
                }
              }
            : {})
        };
      }
    };
  }

  async getMessage(
    tenantId: string,
    sessionId: string,
    runId: string,
    callId: string
  ): Promise<string | null> {
    return this.createReader(tenantId, sessionId, [{ runId, callId }]).getMessage(runId, callId);
  }

  async getCall(
    tenantId: string,
    sessionId: string,
    runId: string,
    callId: string
  ): Promise<unknown | null> {
    return this.createReader(tenantId, sessionId, [{ runId, callId }]).getCall(runId, callId);
  }

  async reconcile(scope: { tenantId: string }, sessionId: string): Promise<void> {
    let afterId = '';
    for (;;) {
      const page = await this.evidence.runsAwaitingProjection(scope, sessionId, afterId, 100);
      for (const run of page) {
        const correlations = await messageReceipts(this.ledger, run.runId);
        for (const call of correlations)
          await projectSessionModelMessage(this.store, scope, sessionId, run, call);
        const legacy = await this.evidence.terminalModelCalls(run.runId);
        for (const call of legacy) {
          if (correlations.some((correlation) => correlation.callId === call.id)) continue;
          await projectLegacySessionModelMessage(this.store, scope, sessionId, run, call);
        }
      }
      if (page.length < 100) break;
      afterId = page[page.length - 1]!.runId;
    }
  }
}

export const sessionModelMessageItemId = (runId: string, callId: string): string =>
  `message:${runId}:${callId}`;

/**
 * US06: the run service's live model delta as one preview-hub frame — the ONE
 * mapping every host (API lane, personal-local desktop, mobile trusted
 * runtime) publishes through, so a frame's item identity can never drift
 * between hosts. Inline tool calls get their ledger ids only after the model
 * call settles, so a draft is addressed by its place in the response; answer
 * frames use the stable `message:<run>:<call>` identity the
 * committed projection later folds under (the committed item repairs missed
 * previews).
 */
export function sessionModelDeltaToPreviewFrame(frame: SessionModelDelta): SessionPreviewFrame {
  if (frame.modelThinking !== undefined)
    return {
      sessionId: frame.sessionId,
      runId: frame.runId,
      itemId: `model-thinking:${frame.runId}:${frame.attemptId}`,
      anchorItemId: `call:${frame.callId}`,
      attemptId: frame.attemptId,
      streamEpoch: frame.attemptId,
      chunkIndex: frame.chunkIndex,
      modelThinking: frame.modelThinking,
      delta: ''
    };
  return {
    sessionId: frame.sessionId,
    runId: frame.runId,
    itemId:
      frame.contentKind === 'tool' && frame.toolCall
        ? `tool-draft:${frame.runId}:${frame.callId}:${frame.toolCall.index}`
        : sessionModelMessageItemId(frame.runId, frame.callId),
    anchorItemId: `call:${frame.callId}`,
    attemptId: frame.attemptId,
    streamEpoch: frame.streamEpoch ?? frame.attemptId,
    chunkIndex: frame.chunkIndex,
    contentKind: frame.contentKind,
    ...(frame.toolCall?.name ? { toolName: frame.toolCall.name.slice(0, 200) } : {}),
    ...(frame.contentKind === 'tool' && frame.toolCall?.name === 'agent.plan'
      ? { processRole: 'control' as const }
      : {}),
    delta: frame.contentKind === 'tool' || frame.contentKind === 'reasoning' ? '' : frame.delta
  };
}

/** The ledger loop and the Harness bridge expose the same message identity. */
export function readLegacySessionModelMessage(
  call: Pick<CallRecord, 'kind' | 'status' | 'result' | 'error'>
): ReturnType<typeof readSessionModelMessage> {
  if (call.kind !== 'model' || !['succeeded', 'failed', 'canceled'].includes(call.status))
    return null;
  const reasoningSummary =
    typeof call.result?.reasoningSummary === 'string' ? call.result.reasoningSummary : '';
  return {
    text: typeof call.result?.content === 'string' ? call.result.content : '',
    ...(reasoningSummary ? { reasoningSummary } : {}),
    status:
      call.status === 'canceled'
        ? 'cancelled'
        : call.status === 'succeeded'
          ? 'succeeded'
          : 'failed',
    failure: call.error ? { message: call.error.message } : null
  };
}

type LegacyMessageCall = Pick<
  CallRecord,
  'id' | 'kind' | 'status' | 'result' | 'error' | 'createdAt' | 'updatedAt'
>;

/** The ordinary ledger loop can finish directly from its last model receipt.
 * Graph nodes, tool finalizations and earlier commentary have separate owners. */
export function legacyResultItemId(
  runId: string,
  output: string | null,
  lastCall:
    | (Pick<CallRecord, 'id' | 'kind' | 'status' | 'result'> & { idempotencyKey?: string })
    | undefined
): string | undefined {
  if (
    !output ||
    lastCall?.kind !== 'model' ||
    lastCall.status !== 'succeeded' ||
    !lastCall.idempotencyKey?.startsWith(`${runId}:model:g`) ||
    !Array.isArray(lastCall.result?.toolCalls) ||
    lastCall.result.toolCalls.length ||
    lastCall.result.content !== output
  )
    return undefined;
  return sessionModelMessageItemId(runId, lastCall.id);
}

export async function projectLegacySessionModelMessage(
  store: SessionStore,
  scope: { tenantId: string },
  sessionId: string,
  run: { runId: string; runRole: string; sourceInputSeq?: number; answeringInputSeq?: number },
  call: LegacyMessageCall
): Promise<void> {
  const message = readLegacySessionModelMessage(call);
  if ((!message?.text && !message?.reasoningSummary) || run.runRole === 'child') return;
  const itemId = sessionModelMessageItemId(run.runId, call.id);
  const eventId = `${itemId}:receipt`;
  await store.appendEvents(scope, sessionId, [
    {
      eventId,
      type:
        message.status === 'succeeded' ? 'agent.message.committed' : 'agent.message.interrupted',
      source: { kind: 'run', id: run.runId, eventId },
      cause: { runId: run.runId, callId: call.id },
      actor: { type: 'agent', id: run.runId },
      itemId,
      payload: {
        runId: run.runId,
        callId: call.id,
        sourceInputSeq: run.sourceInputSeq ?? null,
        answeringInputSeq: run.answeringInputSeq ?? null,
        timelineAt: call.createdAt.toISOString(),
        ...(message.reasoningSummary
          ? { reasoningSummaryLength: message.reasoningSummary.length }
          : {}),
        status: message.status,
        interrupted: message.status !== 'succeeded',
        outputLength: message.text.length
      },
      occurredAt: call.updatedAt
    }
  ]);
}

export function readSessionModelMessage(
  call: Pick<CallCorrelationRecord, 'kind' | 'dispatchState' | 'receipt'> &
    Partial<Pick<CallCorrelationRecord, 'modelInput' | 'requestPurpose'>>
): {
  text: string;
  reasoningSummary?: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  failure: { message: string } | null;
} | null {
  if (
    call.kind !== 'model' ||
    call.requestPurpose === 'tool-review' ||
    call.modelInput?.request.purpose === 'tool-review' ||
    call.dispatchState !== 'completed' ||
    !call.receipt ||
    call.receipt.outcome === 'external-unknown'
  )
    return null;
  const result = call.receipt.result as { text?: unknown } | undefined;
  const blocks = call.receipt.blocks;
  const reasoningSummary = blocks
    ?.flatMap((block) =>
      block.type === 'reasoning' && block.publicSummary === true && typeof block.text === 'string'
        ? [block.text]
        : []
    )
    .join('');
  const text = Array.isArray(blocks)
    ? blocks
        .flatMap((block) =>
          block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
        )
        .join('')
    : typeof result?.text === 'string'
      ? result.text
      : '';
  return {
    text,
    ...(reasoningSummary ? { reasoningSummary } : {}),
    status: call.receipt.outcome,
    failure: call.receipt.reason ? { message: call.receipt.reason } : null
  };
}

/** A final control receipt supplies its own reply without another model dispatch. */
export function readSessionAssistantMessage(
  call: Pick<CallCorrelationRecord, 'kind' | 'dispatchState' | 'receipt' | 'intent'> &
    Partial<Pick<CallCorrelationRecord, 'modelInput' | 'requestPurpose'>>
): ReturnType<typeof readSessionModelMessage> {
  const model = readSessionModelMessage(call);
  if (model) return model;
  const finalization = call.dispatchState === 'completed' ? readNativeFinalization(call) : null;
  return finalization ? { text: finalization.summary, status: 'succeeded', failure: null } : null;
}

/** Rebuildable projection from an existing, fenced dispatch receipt. No text
 * is duplicated in the event log; authorized reads hydrate from that receipt.
 * The dispatch's original start time keeps replies and tools in causal order
 * even when a worker projects several completed calls in one recovery pass.
 * Returns false when the receipt does not produce a conversation message. */
export async function projectSessionModelMessage(
  store: SessionStore,
  scope: { tenantId: string },
  sessionId: string,
  run: { runId: string; runRole: string; sourceInputSeq?: number; answeringInputSeq?: number },
  call: CallCorrelationRecord
): Promise<boolean> {
  const message = readSessionAssistantMessage(call);
  if (
    (!message?.text && !message?.reasoningSummary) ||
    !call.receiptRecordedAt ||
    run.runRole === 'child'
  )
    return false;
  const itemId = sessionModelMessageItemId(run.runId, call.callId);
  const eventId = `${itemId}:receipt`;
  await store.appendEvents(scope, sessionId, [
    {
      eventId,
      type:
        message.status === 'succeeded' ? 'agent.message.committed' : 'agent.message.interrupted',
      source: { kind: 'run', id: run.runId, eventId },
      cause: { runId: run.runId, callId: call.callId },
      actor: { type: 'agent', id: run.runId },
      itemId,
      payload: {
        runId: run.runId,
        callId: call.callId,
        attemptId: call.attemptId,
        sourceInputSeq: run.sourceInputSeq ?? null,
        answeringInputSeq: run.answeringInputSeq ?? null,
        timelineAt: call.intentRecordedAt ?? call.receiptRecordedAt,
        ...(message.reasoningSummary
          ? { reasoningSummaryLength: message.reasoningSummary.length }
          : {}),
        ...(call.kind === 'tool' ? { phase: 'final_answer' } : {}),
        status: message.status,
        interrupted: message.status !== 'succeeded',
        outputLength: message.text.length
      },
      occurredAt: new Date(call.receiptRecordedAt)
    }
  ]);
  return true;
}

/** Commit the public message before the loop may dispatch tools from that reply.
 * Scheduler/HTTP reconciliation repeats the same event id after a crash; it
 * never invokes the provider or tool again. Read only the committed ledger row.
 */
export function createSessionModelReceiptProjector(
  store: SessionStore,
  runs: Pick<RunStore, 'getRun' | 'getRunSession'>,
  ledger: MessageLedger
): (runId: string, callId: string) => Promise<boolean> {
  return async (runId, callId) => {
    const run = await readRunSession(runs, runId);
    const context = run?.input.sessionContext;
    if (!run || !context || run.runRole === 'child') return false;
    const call = (await messageReceipts(ledger, runId, [callId])).find(
      (row) => row.callId === callId
    );
    if (!call || call.kind !== 'model' || call.dispatchState !== 'completed' || !call.receipt)
      throw new Error('session_model_receipt_unavailable');
    return projectSessionModelMessage(
      store,
      { tenantId: run.tenantId },
      context.sessionId,
      {
        runId,
        runRole: run.runRole ?? 'main',
        ...(context.sourceInputSeq ? { sourceInputSeq: context.sourceInputSeq } : {}),
        ...(context.answeringInputSeq ? { answeringInputSeq: context.answeringInputSeq } : {})
      },
      call
    );
  };
}
