import { createHash } from 'node:crypto';
import type { RunStore } from '@keeco/agent-runtime';
import type { WorkflowExecutionStore } from './workflow-execution-store.js';

export interface WorkflowRecoveryFailure {
  code:
    | 'workflow_admission_unavailable'
    | 'workflow_reconciliation_unavailable'
    | 'workflow_cancellation_unavailable';
  executionId?: string;
}

export class WorkflowRecoveryPass {
  private readonly failures: WorkflowRecoveryFailure[] = [];
  private firstError: unknown;

  async attempt<T>(
    code: WorkflowRecoveryFailure['code'],
    operation: () => Promise<T>,
    executionId?: string
  ): Promise<T | undefined> {
    try {
      return await operation();
    } catch (error) {
      if (!this.failures.length) this.firstError = error;
      this.failures.push(executionId ? { code, executionId } : { code });
    }
  }

  finish(report?: (issue: WorkflowRecoveryFailure) => void): void {
    if (!this.failures.length) return;
    if (!report) throw this.firstError;
    for (const issue of this.failures) report(issue);
  }
}

export class WorkflowRunReconciler {
  private beforeId: string | undefined;
  private afterCancelId: string | undefined;

  constructor(
    private readonly executions: WorkflowExecutionStore,
    private readonly runs: Pick<RunStore, 'getRun'>,
    private readonly cancel: (runId: string) => Promise<unknown>
  ) {}

  async reconcileTerminal(limit = 32, pass?: WorkflowRecoveryPass): Promise<void> {
    if (limit < 1) return;
    // Walk immutable IDs backwards so newly admitted work cannot extend a pass indefinitely.
    const sweep = pass ?? new WorkflowRecoveryPass();
    const code = 'workflow_reconciliation_unavailable';
    const rows = await sweep.attempt(code, () =>
      this.executions.listActive(limit + 1, this.beforeId)
    );
    if (rows) {
      this.beforeId = rows.length > limit ? rows[limit - 1]?.id : undefined;
      for (const row of rows.slice(0, limit)) {
        await sweep.attempt(
          code,
          async () => {
            const run = await this.runs.getRun(row.agentRunId);
            if (!run || run.tenantId !== row.tenantId || run.id !== row.agentRunId)
              throw new Error('workflow_run_unavailable');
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
                  `${run.failure?.code ?? 'internal_error'}:${run.failure?.message ?? ''}`.slice(
                    0,
                    512
                  )
              });
            } else if (run.status === 'canceled') {
              await this.executions.settle({
                tenantId: row.tenantId,
                id: row.id,
                expectedVersion: row.version,
                status: 'cancelled'
              });
            }
          },
          row.id
        );
      }
    }
    if (!pass) sweep.finish();
  }

  async propagateCancels(limit = 16, pass?: WorkflowRecoveryPass): Promise<void> {
    if (limit < 1) return;
    const sweep = pass ?? new WorkflowRecoveryPass();
    const code = 'workflow_cancellation_unavailable';
    const rows = await sweep.attempt(code, () =>
      this.executions.listCancellationRequests(limit + 1, this.afterCancelId)
    );
    if (rows) {
      this.afterCancelId = rows.length > limit ? rows[limit - 1]?.id : undefined;
      for (const row of rows.slice(0, limit))
        await sweep.attempt(code, () => this.cancel(row.agentRunId), row.id);
    }
    if (!pass) sweep.finish();
  }

  async requestCancel(tenantId: string, executionId: string): Promise<boolean> {
    const row = await this.executions.requestCancel(tenantId, executionId);
    if (!row) return false;
    if (row.agentRunId !== '') await this.cancel(row.agentRunId);
    return true;
  }
}
