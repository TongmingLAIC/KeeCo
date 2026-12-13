import type {
  AutomationActor,
  AutomationWriteGuard,
  AutomationRun,
  AutomationTask,
  AutomationWork,
  TaskCommand
} from './types.js';

export interface AutomationTaskFilter {
  agentId: string;
  targetSessionId: string;
}

/** Durable tasks, occurrence snapshots and leases shared by the dispatcher and both hosts. */
export interface AutomationStore {
  get(actor: AutomationActor, taskId: string): Promise<AutomationTask>;
  list(
    actor: AutomationActor,
    limit?: number,
    includePaused?: boolean,
    filter?: AutomationTaskFilter
  ): Promise<AutomationTask[]>;
  findWrite(actor: AutomationActor, key: string): Promise<AutomationTask | null>;
  write(
    actor: AutomationActor,
    input: TaskCommand,
    taskId?: string,
    guard?: AutomationWriteGuard
  ): Promise<AutomationTask>;
  setEnabled(actor: AutomationActor, taskId: string, enabled: boolean): Promise<AutomationTask>;
  delete(actor: AutomationActor, taskId: string, expectedDefinitionDigest?: string): Promise<void>;
  listRuns(
    actor: AutomationActor,
    taskId?: string,
    limit?: number,
    runId?: string
  ): Promise<AutomationRun[]>;
  inFlight(actor: AutomationActor, taskId: string): Promise<AutomationRun[]>;
  settleCanceling(runId: string, reason: string): Promise<boolean>;
  materializeDue(limit?: number): Promise<number>;
  watched(limit?: number, afterId?: string): Promise<AutomationTask[]>;
  observeChange(observed: AutomationTask, cursor: string): Promise<boolean>;
  claim(leaseMs?: number): Promise<AutomationWork | null>;
  savePrepared(work: AutomationWork, prepared: Record<string, unknown>): Promise<boolean>;
  started(work: AutomationWork, executionId: string): Promise<boolean>;
  finish(
    work: AutomationWork,
    status: 'succeeded' | 'failed' | 'skipped',
    reason?: string | null
  ): Promise<boolean>;
  release(work: AutomationWork, delayMs: number): Promise<boolean>;
  nextWorkAt?(after?: number): Promise<number | null>;
}
