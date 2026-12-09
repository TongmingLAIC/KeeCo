import type { RunRecord } from '@keeco/agent-runtime';
import {
  recordSessionDecisions,
  type RunBindingReader,
  type RunOrchestratorOptions
} from '@keeco/execution-plane';
import type { HumanDecisions } from '@keeco/plugin-platform';

/** What both hosts' run stores answer for one run. */
type Runs = { getRun(id: string): Promise<RunRecord | null> };

/** A run's scope and sealed binding, read from the host's run store. */
export function runBindingReader(runs: Runs): RunBindingReader {
  return {
    loadRunBinding: async (runId) => {
      const run = await runs.getRun(runId);
      return run
        ? { tenantId: run.tenantId, workspaceId: run.workspaceId, binding: run.binding }
        : null;
    }
  };
}

/** Whether a run still exists and has not settled. */
export function runUnfinished(runs: Runs): (runId: string) => Promise<boolean> {
  return async (runId) => {
    const run = await runs.getRun(runId);
    return !!run && !['succeeded', 'failed', 'canceled'].includes(run.status);
  };
}

/** How a bridged run arms human decisions and records them in its session. */
export function humanDecisionHooks(
  decisions: HumanDecisions,
  runs: Runs,
  sessions: Parameters<typeof recordSessionDecisions>[0]
): Required<Pick<RunOrchestratorOptions, 'decisionSetup' | 'decisionIdle'>> {
  return {
    decisionSetup: (agent, runId) => decisions.setup(agent, runId),
    decisionIdle: async (agent, runId) => {
      await decisions.sync(agent);
      const run = await runs.getRun(runId);
      if (run) await recordSessionDecisions(sessions, run, agent);
    }
  };
}
