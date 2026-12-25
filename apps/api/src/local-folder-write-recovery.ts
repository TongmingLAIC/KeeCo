import { recordedResourceUses } from '@keeco/plugins/composition/recorded-results';
import { supportsFolderWriteRecovery } from '@keeco/execution-plane';
import {
  executionValueDigest,
  nativeToolDispatchQuery,
  runDeadlineAt,
  type RunStore
} from '@keeco/agent-runtime';
import type { RunLedgerPort, SessionOwnershipRecord } from '@keeco/harness';
import { LocalRunLedger } from '@keeco/plugin-platform';
import { sqliteEngine } from '@keeco/storage';
import { localRunLedgerOptions } from './local-run-ledger.js';
import type { SqliteDatabase } from '@keeco/storage';
import { discardLocalWriteStage } from '@keeco/plugins/composition/libraries/workspace/write-stage';

const matchingOperation = `c.provider_or_tool = json_extract(c.intent,'$.executionPin.capability')
  AND json_type(c.intent,'$.resourceCommit') IS NULL
  AND ((c.provider_or_tool IN ('workspace.files.write','project.files.write')
        AND json_type(j.evidence,'$.edit') IS NULL)
    OR (c.provider_or_tool IN ('workspace.files.edit','project.files.edit')
        AND json_type(j.evidence,'$.edit.beforeDigest')='text'
        AND json_type(j.evidence,'$.edit.replacements')='integer'
        AND json_extract(j.evidence,'$.edit.replacements') > 0))`;

const journal = `SELECT c.call_id,c.attempt_id,c.provider_or_tool,c.writer_fence,c.intent,
  m.writer_fence AS current_fence,m.runtime_session_id,j.original_generation,j.original_fence,j.evidence,j.file_result
  FROM local_folder_write_evidence j JOIN agent_call_correlations c ON c.run_id=j.run_id
  AND c.call_id=j.call_id AND c.attempt_id=j.attempt_id AND c.writer_fence=j.active_fence
  JOIN agent_runs r ON r.id=c.run_id AND r.execution_scope IS NULL
  JOIN agent_session_mappings m ON m.run_id=r.id AND m.tenant_id=r.tenant_id
   AND m.runtime_session_id=j.runtime_session_id AND m.released_at IS NULL
   AND julianday(m.lease_expires_at)>julianday('now')
  WHERE j.run_id=? AND r.lease_generation=? AND j.original_generation<r.lease_generation
   AND r.status='running' AND r.execution_kind='harness' AND json_extract(r.barrier,'$.active')=0
   AND json_extract(r.binding,'$.closureDigest')=j.binding_digest
   AND c.kind='tool' AND c.receipt IS NULL AND c.receipt_recorded_at IS NULL
   AND ${matchingOperation}
   AND json_extract(c.intent,'$.sideEffect')='external-unknown'
   AND json_type(c.intent,'$.notDispatched') IS NULL`;

export async function originalFolderWrite(
  db: SqliteDatabase,
  runId: string,
  generation: number,
  capability: string,
  args: Record<string, unknown>,
  callId?: string
) {
  if (!callId || !callId.startsWith('tool:')) return;
  const rows = await db.query(
    journal +
      ` AND ((c.dispatch_state='external-unknown' AND m.writer_fence<>c.writer_fence)
    OR (c.dispatch_state='in-flight' AND m.writer_fence=c.writer_fence))` +
      ' AND c.call_id=? AND c.provider_or_tool=?',
    [runId, generation, callId, capability]
  );
  const matching = rows.rows.filter(
    (row) =>
      executionValueDigest(JSON.parse(String(row.intent)).arguments) === executionValueDigest(args)
  );
  if (matching.length !== 1) return;
  const row = matching[0]!;
  return {
    generation: Number(row.original_generation),
    writerFence: String(row.original_fence),
    currentFence: String(row.current_fence),
    runtimeSessionId: String(row.runtime_session_id),
    callId: String(row.call_id)
  };
}

type Begin = Parameters<RunLedgerPort['beginDispatch']>[0];

export class LocalFolderRunLedger extends LocalRunLedger {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly runs: RunStore
  ) {
    super(sqliteEngine(db), localRunLedgerOptions(db, { resourceUses: recordedResourceUses }));
  }

  async listRecoverableResourceCalls(
    ownership: SessionOwnershipRecord,
    seal: { generation: number; bindingDigest: string }
  ) {
    const rows = await this.db.query(
      journal +
        ` AND m.writer_fence=? AND m.runtime_session_id=? AND j.binding_digest=?
      AND c.dispatch_state='external-unknown' AND c.writer_fence<>m.writer_fence`,
      [
        ownership.runId,
        seal.generation,
        ownership.writerFence,
        ownership.runtimeSessionId,
        seal.bindingDigest
      ]
    );
    return rows.rows.map((row) => String(row.call_id));
  }
  override async beginDispatch(input: Begin): ReturnType<RunLedgerPort['beginDispatch']> {
    const reviewed = input.reviewedResourceInputIds;
    if (!reviewed || input.replayOnly || input.intent?.childWait === 'session-plan-v1')
      return super.beginDispatch(input);
    const { runId, runtimeSessionId, writerFence } = input.ownership;
    return this.db.coordinate('agent-run:' + runId, async () => {
      const run = await this.runs.getRun(runId);
      const sessionId = run?.input.sessionContext?.sessionId;
      if (
        !run?.binding ||
        !sessionId ||
        !(await this.runs.revalidateSessionRun?.(runId, sessionId))?.ok ||
        !((runDeadlineAt(run) ?? Infinity) > Date.now())
      )
        return { state: 'refused', reason: 'project_write_dispatch_invalid' };
      const candidates = await this.db.query(
        journal +
          ` AND m.writer_fence=? AND m.runtime_session_id=? AND c.call_id=?
        AND c.dispatch_state='external-unknown' AND c.writer_fence<>m.writer_fence`,
        [runId, run.leaseGeneration, writerFence, runtimeSessionId, input.callId]
      );
      const row = candidates.rows[0];
      if (
        !row ||
        input.kind !== 'tool' ||
        row.attempt_id !== input.attemptId ||
        row.provider_or_tool !== input.providerOrTool ||
        !input.intent ||
        executionValueDigest(JSON.parse(String(row.intent))) !== executionValueDigest(input.intent)
      )
        return { state: 'refused', reason: 'dispatch_identity_conflict' };
      const ref = {
        kind: 'native-tool' as const,
        runId,
        runtimeSessionId,
        writerFence,
        generation: run.leaseGeneration,
        bindingDigest: run.binding.closureDigest,
        callId: input.callId,
        attemptId: input.attemptId
      };
      try {
        await this.db.transaction([
          {
            sql: `SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM agent_run_inputs WHERE run_id=?
             AND (processed_at IS NULL OR processed_event_seq IS NULL)
             AND (session_event_seq IS NULL OR accepted_at IS NULL OR legacy_processed_at IS NOT NULL
                  OR input_id NOT IN (SELECT value FROM json_each(?))))`,
            params: [runId, JSON.stringify(reviewed)],
            expectRows: 1
          },
          {
            sql:
              journal +
              " AND m.writer_fence=? AND c.call_id=? AND c.dispatch_state='external-unknown'",
            params: [runId, run.leaseGeneration, writerFence, input.callId],
            expectRows: 1
          },
          {
            sql: `UPDATE agent_call_correlations SET writer_fence=?,dispatch_state='in-flight' WHERE run_id=? AND call_id=?`,
            params: [writerFence, runId, input.callId]
          },
          {
            sql: 'UPDATE local_folder_write_evidence SET active_fence=?,reviewed_inputs=? WHERE run_id=? AND call_id=?',
            params: [writerFence, JSON.stringify(reviewed), runId, input.callId]
          },
          { ...nativeToolDispatchQuery(ref, true), expectRows: 1 }
        ]);
      } catch (error) {
        if ((error as { code?: string }).code === 'sqlite_compare_and_swap_failed')
          return { state: 'refused', reason: 'input-pending' };
        throw error;
      }
      return { state: 'new', fence: writerFence };
    });
  }
  async discardUncommittedResourceStage(ownership: SessionOwnershipRecord, callId: string) {
    const row = (
      await this.db.query(
        `SELECT j.evidence FROM local_folder_write_evidence j
      JOIN agent_session_mappings m ON m.run_id=j.run_id AND m.runtime_session_id=j.runtime_session_id
      JOIN agent_call_correlations c ON c.run_id=j.run_id AND c.call_id=j.call_id AND c.attempt_id=j.attempt_id
      WHERE j.run_id=? AND j.call_id=? AND m.writer_fence=? AND m.runtime_session_id=? AND m.released_at IS NULL
      AND julianday(m.lease_expires_at)>julianday('now') AND c.writer_fence=j.active_fence
      AND c.dispatch_state IN ('external-unknown','in-flight') AND c.receipt IS NULL`,
        [ownership.runId, callId, ownership.writerFence, ownership.runtimeSessionId]
      )
    ).rows[0];
    if (row) discardLocalWriteStage(String(row.evidence));
  }
  override async recordReceipt(...[record, receipt]: Parameters<LocalRunLedger['recordReceipt']>) {
    if (
      record.kind === 'tool' &&
      (supportsFolderWriteRecovery(record.intent?.executionPin?.capability) ||
        supportsFolderWriteRecovery(record.providerOrTool))
    ) {
      const row = (
        await this.db.query(
          `SELECT j.evidence,j.file_result,j.attempt_id,j.active_fence,c.provider_or_tool,c.intent,
            (${matchingOperation}) AS matches_operation
           FROM local_folder_write_evidence j
           JOIN agent_call_correlations c ON c.run_id=j.run_id AND c.call_id=j.call_id
           WHERE j.run_id=? AND j.call_id=?`,
          [record.runId, record.callId]
        )
      ).rows[0];
      if (row) {
        if (
          !row.matches_operation ||
          row.attempt_id !== record.attemptId ||
          row.active_fence !== record.writerFence ||
          row.provider_or_tool !== record.providerOrTool ||
          executionValueDigest(JSON.parse(String(row.intent))) !==
            executionValueDigest(record.intent)
        )
          throw new Error('dispatch_identity_conflict');
        const { edit } = JSON.parse(String(row.evidence)) as {
          edit?: { replacements: number; cancelled?: boolean };
        };
        const current = {
          sql: `SELECT 1 FROM agent_session_mappings WHERE run_id=? AND writer_fence=?
          AND released_at IS NULL AND julianday(lease_expires_at)>julianday('now')`,
          params: [record.runId, record.writerFence],
          expectRows: 1
        };
        return this.db.withCommitGuard([current], async () => {
          await this.db.query('SELECT 1');
          let settledReceipt = receipt;
          const result = receipt.result as
            | {
                isError?: boolean;
                value?: { file?: unknown; replacements?: number };
                error?: { info?: { code?: string } };
              }
            | undefined;
          if (receipt.outcome === 'succeeded') {
            if (
              !row.file_result ||
              edit?.cancelled ||
              receipt.toolResultVersion !== 'native-tool-result-v1' ||
              result?.isError !== false ||
              !result.value?.file ||
              result.value.replacements !== edit?.replacements ||
              executionValueDigest(result.value.file) !==
                executionValueDigest(JSON.parse(String(row.file_result)))
            )
              throw new Error('project_write_outcome_unconfirmed');
          } else if (!(
            edit?.cancelled === true &&
            !row.file_result &&
            receipt.outcome === 'failed' &&
            receipt.toolResultVersion === 'native-tool-result-v1' &&
            result?.isError === true &&
            result.error?.info?.code === 'DISPATCH_REFUSED'
          )) {
            discardLocalWriteStage(String(row.evidence));
            // A write that had begun never settles as a plain failure: without a
            // recorded file result its effect stays unknown.
            settledReceipt =
              receipt.outcome === 'external-unknown'
                ? receipt
                : { ...receipt, outcome: 'external-unknown' as const };
          }
          return super.recordReceipt(record, settledReceipt);
        });
      }
    }
    return super.recordReceipt(record, receipt);
  }
}
