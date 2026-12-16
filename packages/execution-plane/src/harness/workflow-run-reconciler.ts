import { createHash } from 'node:crypto';
import type { RunStore } from '@keeco/agent-runtime';
import type { WorkflowExecutionStore } from './workflow-execution-store.js';

export class WorkflowRunReconciler {
  private beforeId: string | undefined;
  private afterCancelId: string | undefined;

  constructor(
    private readonly executions: WorkflowExecutionStore,
    private readonly runs: Pick<RunStore, 'getRun'>,
    private readonly cancel: (runId: string) => Promise<unknown>
  ) {}

  async reconcileTerminal(limit = 32): Promise<void> {
    if (limit < 1) return;
    // Walk immutable IDs backwards so newly admitted work cannot extend a pass indefinitely.
    const rows = await this.executions.listActive(limit + 1, this.beforeId);
    this.beforeId = rows.length > limit ? rows[limit - 1]?.id : undefined;
    for (const row of rows.slice(0, limit)) {
      const run = await this.runs.getRun(row.agentRunId);
      if (!run) continue;
      if (run.status === 'succeeded') {
        await this.executions.settle({
          tenantId: row.tenantId,
          id: row.id,
          expectedVersion: row.version,
          status: 'succeeded',
          output: run.output === null ? null : JSON.parse(run.output),
          outputDigest: `sha256:${createHash('sha256')
            .update(run.output ?? '', 'utf8')
            .digest('hex')}`
        });
      } else if (run.status === 'failed') {
        await this.executions.settle({
          tenantId: row.tenantId,
          id: row.id,
          expectedVersion: row.version,
          status: 'failed',
          failureCode:
            `${run.failure?.code ?? 'internal_error'}:${run.failure?.message ?? ''}`.slice(0, 512)
        });
      } else if (run.status === 'canceled') {
        await this.executions.settle({
          tenantId: row.tenantId,
          id: row.id,
          expectedVersion: row.version,
          status: 'cancelled'
        });
      }
    }
  }

  async propagateCancels(limit = 16): Promise<void> {
    if (limit < 1) return;
    // A requested run stays active until the ledger acknowledges its cancellation.
    const rows = await this.executions.listCancellationRequests(limit + 1, this.afterCancelId);
    this.afterCancelId = rows.length > limit ? rows[limit - 1]?.id : undefined;
    for (const row of rows.slice(0, limit)) await this.cancel(row.agentRunId);
  }

  async requestCancel(tenantId: string, executionId: string): Promise<boolean> {
    const row = await this.executions.requestCancel(tenantId, executionId);
    if (!row) return false;
    if (row.agentRunId !== '') await this.cancel(row.agentRunId);
    return true;
  }
}
