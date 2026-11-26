import type { CallCorrelationRecord } from '@keeco/harness';
import type { SessionStore } from '@keeco/plugins/sessions';
import type { Pool } from 'pg';
import {
  isRoutineLookup,
  readNativeFinalization,
  type CallRecord,
  type RunRecord,
  type SessionModelDelta
} from '@keeco/agent-runtime';
import type { SessionPreviewFrame } from '@keeco/contracts';
import { creatorModelReceipt } from '@keeco/plugins/authoring';

/**
 * A model dispatch owns its reply. Run settlement never replaces it with
 * the last reply of a different dispatch in the same execution.
 *
 * Host-neutral: all dialect-specific reads live behind
 * `SessionMessageEvidenceSource`. `PgSessionModelMessages` is the cloud
 * wrapper; the desktop composes the same class with a SQLite evidence
 * source and the same `RunLedgerPort`.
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

/** Postgres `agent_runs` / `agent_calls` — the cloud evidence source. */
export class PgSessionMessageEvidenceSource implements SessionMessageEvidenceSource {
  constructor(private readonly pool: Pool) {}

  async boundRunIds(
    scope: { tenantId: string },
    sessionId: string,
    runIds: readonly string[]
  ): Promise<string[]> {
    if (!runIds.length) return [];
    const bound = await this.pool.query<{ id: string }>(
      "SELECT id FROM agent_runs WHERE id=ANY($1::text[]) AND tenant_id=$2 AND session_id=$3 AND run_role<>'child'",
      [[...new Set(runIds)], scope.tenantId, sessionId]
    );
    return bound.rows.map((row) => row.id);
  }

  async loadLegacyCalls(
    runId: string,
    callIds?: readonly string[]
  ): Promise<SessionMessageLegacyCall[]> {
    const result = await this.pool.query<SessionMessageLegacyCall>(
      `SELECT id, kind, status, result, error,
       CASE WHEN kind='tool' THEN jsonb_build_object(
         'toolCallId', input->'toolCallId', 'rawArguments', input->'rawArguments'
       ) ELSE '{}'::jsonb END AS input,
       capability_id AS "capabilityId", created_at AS "createdAt", updated_at AS "updatedAt"
       FROM agent_calls WHERE run_id=$1${callIds === undefined ? '' : ' AND id = ANY($2::text[])'}`,
      callIds === undefined ? [runId] : [runId, [...callIds]]
    );
    return result.rows;
  }

  async loadLegacyCallsBatch(
    pairs: readonly { runId: string; callId: string }[]
  ): Promise<SessionMessageLegacyCall[]> {
    if (!pairs.length) return [];
    const result = await this.pool.query<SessionMessageLegacyCall & { runId: string }>(
      `SELECT c.run_id AS "runId", c.id, c.kind, c.status, c.result, c.error,
        CASE WHEN c.kind='tool' THEN jsonb_build_object(
          'toolCallId', c.input->'toolCallId', 'rawArguments', c.input->'rawArguments'
        ) ELSE '{}'::jsonb END AS input,
        c.capability_id AS "capabilityId", c.created_at AS "createdAt", c.updated_at AS "updatedAt"
       FROM unnest($1::text[], $2::text[]) AS requested(run_id, call_id)
       JOIN agent_calls c ON c.run_id=requested.run_id AND c.id=requested.call_id`,
      [pairs.map((pair) => pair.runId), pairs.map((pair) => pair.callId)]
    );
    return result.rows;
  }

  async runsAwaitingProjection(
    scope: { tenantId: string },
    sessionId: string,
    afterId: string,
    limit: number
  ): Promise<SessionMessageRunCandidate[]> {
    const page = await this.pool.query<{
      id: string;
      run_role: string;
      source_input_seq: number | null;
      answering_input_seq: number | null;
    }>(
      `SELECT r.id, r.run_role,
         r.input->'sessionContext'->'sourceInputSeq' AS source_input_seq,
         r.input->'sessionContext'->'answeringInputSeq' AS answering_input_seq
       FROM agent_runs r
       WHERE r.tenant_id=$1 AND r.session_id=$2 AND r.id>$3 AND r.run_role<>'child'
       AND (EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id=r.id
         AND c.dispatch_state='completed'
         AND ((c.kind='model' AND (COALESCE(c.receipt->'result'->>'text','')<>'' OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.receipt->'blocks')='array'
             THEN c.receipt->'blocks' ELSE '[]'::jsonb END) b
           WHERE (b->>'type'='text' OR (b->>'type'='reasoning' AND b->'publicSummary'='true'::jsonb))
             AND COALESCE(b->>'text','')<>'')))
           OR (c.kind='tool' AND c.intent->'executionPin'->>'capability'='agent.finish'
             AND c.receipt->>'outcome'='succeeded'
             AND c.receipt->'result'->'isError'='false'::jsonb
             AND c.receipt->'result'->'concludesTurn'='true'::jsonb
             AND c.receipt->'result'->'value'->>'status' IN ('completed','blocked')
             AND COALESCE(c.receipt->'result'->'value'->>'summary','')<>''))
         AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=r.session_id
           AND e.source_kind='run' AND e.source_id=r.id
           AND e.source_event_id='message:' || r.id || ':' || c.call_id || ':receipt'))
       OR EXISTS (SELECT 1 FROM agent_calls c WHERE c.run_id=r.id AND c.kind='model'
         AND c.status IN ('succeeded','failed','canceled')
         AND COALESCE(c.result->>'content','')<>''
         AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=r.session_id
           AND e.source_kind='run' AND e.source_id=r.id
           AND e.source_event_id='message:' || r.id || ':' || c.id || ':receipt')))
       ORDER BY r.id LIMIT $4`,
      [scope.tenantId, sessionId, afterId, limit]
    );
    return page.rows.map((row) => ({
      runId: row.id,
      runRole: row.run_role,
      ...(typeof row.source_input_seq === 'number' ? { sourceInputSeq: row.source_input_seq } : {}),
      ...(typeof row.answering_input_seq === 'number'
        ? { answeringInputSeq: row.answering_input_seq }
        : {})
    }));
  }

  async terminalModelCalls(runId: string): Promise<SessionMessageLegacyCall[]> {
    const legacy = await this.pool.query<SessionMessageLegacyCall>(
      `SELECT id, kind, status, result, error, created_at AS "createdAt", updated_at AS "updatedAt"
       FROM agent_calls WHERE run_id=$1 AND kind='model' AND status IN ('succeeded','failed','canceled')
       ORDER BY created_at, id`,
      [runId]
    );
    return legacy.rows;
  }
}

/** Shared read/recovery adapter for HTTP and worker composition. */
export class SessionModelMessages {
  constructor(
    private readonly evidence: SessionMessageEvidenceSource,
    private readonly ledger: Pick<
      import('@keeco/harness').RunLedgerPort,
      'loadCorrelations' | 'loadCorrelationsBatch'
    >,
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
          (call.dispatchState === 'completed' &&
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
          if (call.kind !== 'tool' || call.dispatchState !== 'completed' || !call.receipt)
            return null;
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
        const correlations = await this.ledger.loadCorrelations(run.runId);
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

/** Compatibility wrapper for existing cloud composition (same behavior as before). */
export class PgSessionModelMessages extends SessionModelMessages {
  constructor(
    pool: Pool,
    ledger: Pick<
      import('@keeco/harness').RunLedgerPort,
      'loadCorrelations' | 'loadCorrelationsBatch'
    >,
    store: SessionStore
  ) {
    super(new PgSessionMessageEvidenceSource(pool), ledger, store);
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
  return {
    sessionId: frame.sessionId,
    runId: frame.runId,
    itemId:
      frame.contentKind === 'tool' && frame.toolCall
        ? `tool-draft:${frame.runId}:${frame.callId}:${frame.toolCall.index}`
        : sessionModelMessageItemId(frame.runId, frame.callId),
    anchorItemId: `call:${frame.callId}`,
    attemptId: frame.attemptId,
    streamEpoch: frame.attemptId,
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
  const calls = call.result?.toolCalls;
  if (
    call.status === 'succeeded' &&
    Array.isArray(calls) &&
    calls.length &&
    calls.every(isRoutineLookup)
  )
    return null;
  return {
    text: typeof call.result?.content === 'string' ? call.result.content : '',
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

export async function projectLegacySessionModelMessage(
  store: SessionStore,
  scope: { tenantId: string },
  sessionId: string,
  run: { runId: string; runRole: string; sourceInputSeq?: number; answeringInputSeq?: number },
  call: LegacyMessageCall
): Promise<void> {
  const message = readLegacySessionModelMessage(call);
  if (!message?.text || run.runRole === 'child') return;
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
    Partial<Pick<CallCorrelationRecord, 'modelInput'>>
): {
  text: string;
  reasoningSummary?: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  failure: { message: string } | null;
} | null {
  if (
    call.kind !== 'model' ||
    call.modelInput?.request.purpose === 'tool-review' ||
    call.dispatchState !== 'completed' ||
    !call.receipt ||
    call.receipt.outcome === 'external-unknown'
  )
    return null;
  const result = call.receipt.result as
    { text?: unknown; toolCalls?: { name: string; arguments?: string }[] } | undefined;
  const calls =
    call.receipt.blocks?.filter((block) => block.type === 'tool-call') ?? result?.toolCalls;
  if (
    call.receipt.outcome === 'succeeded' &&
    Array.isArray(calls) &&
    calls.length &&
    calls.every(isRoutineLookup)
  )
    return null;
  const text = Array.isArray(call.receipt.blocks)
    ? call.receipt.blocks
        .flatMap((block) =>
          block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
        )
        .join('')
    : typeof result?.text === 'string'
      ? result.text
      : '';
  const reasoningSummary = call.receipt.blocks
    ?.flatMap((block) =>
      block.type === 'reasoning' && block.publicSummary === true && typeof block.text === 'string'
        ? [block.text]
        : []
    )
    .join('');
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
    Partial<Pick<CallCorrelationRecord, 'modelInput'>>
): ReturnType<typeof readSessionModelMessage> {
  const model = readSessionModelMessage(call);
  if (model) return model;
  const finalization = call.dispatchState === 'completed' ? readNativeFinalization(call) : null;
  return finalization ? { text: finalization.summary, status: 'succeeded', failure: null } : null;
}

/** Rebuildable projection from an existing, fenced dispatch receipt. No text
 * is duplicated in the event log; authorized reads hydrate from that receipt.
 * The dispatch's original start time keeps replies and tools in causal order
 * even when a worker projects several completed calls in one recovery pass. */
export async function projectSessionModelMessage(
  store: SessionStore,
  scope: { tenantId: string },
  sessionId: string,
  run: { runId: string; runRole: string; sourceInputSeq?: number; answeringInputSeq?: number },
  call: CallCorrelationRecord
): Promise<void> {
  const message = readSessionAssistantMessage(call);
  if (
    (!message?.text && !message?.reasoningSummary) ||
    !call.receiptRecordedAt ||
    run.runRole === 'child'
  )
    return;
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
}

/** Commit the public message before the loop may dispatch tools from that reply.
 * Scheduler/HTTP reconciliation repeats the same event id after a crash; it
 * never invokes the provider or tool again. Read only the committed ledger row.
 */
export function createSessionModelReceiptProjector(
  store: SessionStore,
  runs: { getRun(id: string): Promise<RunRecord | null> },
  ledger: Pick<import('@keeco/harness').RunLedgerPort, 'loadCorrelations'>
): (runId: string, callId: string) => Promise<void> {
  return async (runId, callId) => {
    const run = await runs.getRun(runId);
    const context = run?.input.sessionContext;
    if (!run || !context || run.runRole === 'child') return;
    const call = (await ledger.loadCorrelations(runId, [callId])).find(
      (row) => row.callId === callId
    );
    if (!call || call.kind !== 'model' || call.dispatchState !== 'completed' || !call.receipt)
      throw new Error('session_model_receipt_unavailable');
    await projectSessionModelMessage(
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
