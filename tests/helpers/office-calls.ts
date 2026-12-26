import { newEntityId } from '@keeco/ids';
import { LocalRunLedger } from '@keeco/plugin-platform';
import { recordedResourceUses } from '@keeco/plugins/composition/recorded-results';
import type { StorageEngine } from '@keeco/storage/driver';
import { SqlRunStore } from '../../packages/agent-runtime/src/store/sql-store.js';

export interface OfficeCall {
  id?: string;
  operation?: string;
  documentId?: string;
  outcome?: 'succeeded' | 'failed';
  isError?: boolean;
  /** Leaves the call dispatched. */
  pending?: boolean;
  /** The single `office.use` tool that recorded calls before each operation had its own. */
  envelope?: boolean;
}

/** Settles Office calls of one run through the ledger that kind of run writes. */
export async function officeCalls(
  engine: StorageEngine,
  run: { id: string; kind: 'legacy' | 'harness'; tenantId: string; sessionId: string }
) {
  const fence = `fence-${run.id}`;
  const lease = new Date(Date.now() + 3_600_000).toISOString();
  let counter = 0;
  const at = () => new Date(Date.UTC(2026, 10, 2, 0, 0, counter));
  const ledger = new LocalRunLedger(engine, { now: at, resourceUses: recordedResourceUses });
  const store = new SqlRunStore(engine, { resourceUses: recordedResourceUses });
  if (run.kind === 'harness')
    await engine.query(
      `INSERT INTO agent_session_mappings(tenant_id,conversation_id,run_id,runtime_session_id,publication_id,generation_id,writer_fence,lease_expires_at,created_at,updated_at)
       VALUES(?,?,?,?,'publication','generation',?,?,?,?)`,
      [run.tenantId, run.sessionId, run.id, `runtime-${run.id}`, fence, lease, lease, lease]
    );
  return async (value: Record<string, unknown>, call: OfficeCall = {}) => {
    counter++;
    const id = call.id ?? newEntityId(),
      attemptId = `attempt-${id}`,
      now = at().toISOString();
    const operation = call.operation ?? 'compose';
    const tool = call.envelope ? 'office.use' : `office.${operation}`;
    const args = {
      ...(call.envelope ? { operation } : {}),
      arguments: {
        documentId: call.documentId ?? value['documentId'],
        plan: { text: 'PRIVATE_PLAN'.repeat(10000) }
      }
    };
    const outcome = call.outcome ?? 'succeeded';
    if (run.kind === 'legacy') {
      const legacyInput = { ...args, toolCallId: id, rawArguments: JSON.stringify(args) };
      await engine.query(
        `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,attempt_count,side_effect,created_at,updated_at)
         VALUES(?,?,'task','tool','dispatched',?,'1.0.0',?,?,1,1,'idempotent',?,?)`,
        [id, run.id, tool, JSON.stringify(legacyInput), id, now, now]
      );
      await engine.query(
        `INSERT INTO agent_attempts(id,call_id,run_id,generation,target_id,status,lease_expires_at,dispatched_at)
         VALUES(?,?,?,1,'target','in-flight',?,?)`,
        [attemptId, id, run.id, lease, now]
      );
      if (!call.pending)
        await store.applyReceipt({
          attemptId,
          receipt: { attemptId, leaseGeneration: 1, outcome, output: value },
          now: at()
        });
    } else {
      const intent = { arguments: args };
      await engine.query(
        `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,dispatch_state,kind,writer_fence,intent_recorded_at,intent)
         VALUES(?,?,?,?,'in-flight','tool',?,?,?)`,
        [run.id, id, attemptId, tool, fence, now, JSON.stringify(intent)]
      );
      if (!call.pending)
        await ledger.recordReceipt(
          {
            runId: run.id,
            callId: id,
            attemptId,
            providerOrTool: tool,
            kind: 'tool',
            intent: intent as never,
            writerFence: fence
          },
          { outcome, result: { value, isError: call.isError ?? false } }
        );
    }
    return id;
  };
}
