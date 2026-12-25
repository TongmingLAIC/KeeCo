import type { AgentRunService } from '@keeco/agent-runtime';
import type { SessionExecutionPort, SessionInputRecord } from '@keeco/session';

export interface ServiceScope {
  preflight(
    input: Parameters<SessionExecutionPort['preflight']>[0],
    nativeTools: readonly string[]
  ):
    | { kind: 'refused'; reason: string }
    | {
        kind: 'restricted';
        tools: readonly string[];
        budget?: NonNullable<Parameters<AgentRunService['prepareSessionExecution']>[0]['budget']>;
      }
    | null;
  firstInput(input: SessionInputRecord, nativeTools: readonly string[]): readonly string[] | null;
}
