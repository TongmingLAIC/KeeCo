import type { ToolDecisionPolicy } from '@keeco/harness/runtime/tools';
import { effectiveApprovalMode } from '@keeco/agent-runtime/portable';
import { createHash } from 'node:crypto';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import { sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import type { ExternalFileApproval } from '@keeco/plugins/composition/libraries/external-protocol';

/** Same durable approvals and decision API as native tools; no second UI/authority.
 * The external call is the live holder. Its ID is a fence reference, not a new
 * runtime session or a permission token. File asks are never remembered as rules.
 */
export function createExternalResourceApproval(
  database: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate'>,
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  policy: ToolDecisionPolicy | undefined
) {
  const port = new SqlRunToolApprovalPort(sqliteEngine(database));
  return async (
    run: RunRecord,
    request: {
      id: string;
      externalCallId: string;
      provider: string;
      toolName: string;
      arguments: Record<string, unknown>;
      reason: string;
    },
    signal: AbortSignal
  ) => {
    // No composed policy: no card, so nothing is approved.
    if (!policy) return false;
    const live = async () => {
      if (signal.aborted) return false;
      const current = await runs.getRun(run.id);
      if (
        !current?.binding ||
        current.status !== 'running' ||
        current.barrier.active ||
        current.binding.closureDigest !== run.binding?.closureDigest ||
        current.leaseGeneration !== run.leaseGeneration ||
        current.input.sessionContext?.sessionId !== run.input.sessionContext?.sessionId ||
        !(await runs.revalidateSessionRun?.(run.id))?.ok
      )
        return false;
      const external = (
        await database.query(
          `SELECT id FROM external_agent_calls WHERE id = ? AND run_id = ? AND provider = ?
         AND session_id = ? AND state = 'dispatched'`,
          [request.externalCallId, run.id, request.provider, run.input.sessionContext!.sessionId]
        )
      ).rows[0];
      return !!external;
    };
    const { decision } = await policy.decide({
      mode: effectiveApprovalMode(run) ?? 'on_demand',
      revision: run.approvalPolicy?.revision ?? 0,
      sideEffect: 'external-unknown',
      risk: 'external',
      authorization: (await live())
        ? { kind: 'granted' }
        : { kind: 'denied', reason: 'external_call_unavailable' },
      mandatoryReason: request.reason
    });
    if (decision.kind !== 'ask') return false;
    const argumentsJson = JSON.stringify(request.arguments);
    const argumentsDigest = createHash('sha256').update(argumentsJson).digest('hex');
    const expiresAt = new Date(
      Math.min(
        Date.now() + 180_000,
        run.budget.runDeadlineMs === null
          ? Infinity
          : run.createdAt.getTime() + run.budget.runDeadlineMs
      )
    );
    try {
      const recorded = await port.recordPendingApproval({
        runId: run.id,
        runtimeSessionId: run.input.sessionContext!.sessionId,
        callId: request.id,
        toolName: request.toolName,
        argumentsJson,
        argumentsDigest,
        reason: request.reason,
        explanation: request.reason,
        writerFence: request.externalCallId,
        expiresAt
        // Always a concrete one-time decision. Neither a prior delegation approval
        // nor a mode change grants arbitrary future file writes to the peer.
      });
      if (recorded.outcome === 'refused' || !(await live())) return false;
      const decision = await port.awaitApproval(run.id, request.id, signal);
      return decision === 'approved' && (await live());
    } finally {
      // Cancel only this expired/cancelled waiter, never unrelated native asks.
      await database.query(
        `UPDATE agent_run_tool_approvals SET status = 'cancelled', decided_at = ?, decided_by = 'external-call-closed'
         WHERE run_id = ? AND call_id = ? AND status = 'pending'`,
        [new Date().toISOString(), run.id, request.id]
      );
    }
  };
}

export function createExternalFileApproval(
  database: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate'>,
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  policy: ToolDecisionPolicy | undefined
) {
  const approve = createExternalResourceApproval(database, runs, policy);
  return (run: RunRecord, request: ExternalFileApproval, signal: AbortSignal) =>
    approve(
      run,
      {
        id: request.id,
        externalCallId: request.externalCallId,
        provider: request.provider,
        toolName: `external.${request.provider}.file.${request.operation}`,
        reason: '仅批准所展示的这一次文件修改；不授予终端或其他目录权限。',
        arguments: {
          provider: request.provider,
          operation: request.operation === 'write' ? '写入文件' : '修改代码',
          path: request.path,
          workspace: request.workspace,
          ...(request.projectGrantId ? { projectGrantId: request.projectGrantId } : {}),
          before: request.before,
          after: request.after,
          externalCallId: request.externalCallId,
          externalToolCallId: request.toolCallId
        }
      },
      signal
    );
}
