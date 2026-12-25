// Narrowed deep import: the FULL agent-protocol barrel re-exports the Node
// platform facilities (node:crypto/node:util installers), which would leak
// into Node-free closures (the mobile trusted bundle) that re-export this
// module. The context-evidence subpath is the actual owner of these symbols.
export {
  sectionsWithoutWithheld,
  sessionToolEvidence,
  type SessionToolEvidence,
  type WithheldHistory
} from '@keeco/agent-protocol/context-evidence';
import type { RunRecord } from './domain/state.js';

/** Historical evidence authority, separate from driver state, budgets and model binding.
 * The complete server-sealed Session snapshot is retained; a stored digest alone is not proof. */
export interface RunHistorySource extends Pick<RunRecord, 'id' | 'tenantId' | 'workspaceId'> {
  readonly input: Pick<RunRecord['input'], 'principal' | 'sessionContext'>;
  readonly binding: Pick<NonNullable<RunRecord['binding']>, 'principal' | 'tools'> | null;
}

export function runHistorySource(run: RunHistorySource): RunHistorySource {
  return structuredClone(runHistorySourceFields(run));
}

/** Project live authority fields for immediate comparison with a sealed snapshot. */
export function runHistorySourceFields(run: RunHistorySource): RunHistorySource {
  return {
    id: run.id,
    tenantId: run.tenantId,
    workspaceId: run.workspaceId,
    input: {
      ...(run.input.principal !== undefined ? { principal: run.input.principal } : {}),
      ...(run.input.sessionContext !== undefined
        ? { sessionContext: run.input.sessionContext }
        : {})
    },
    binding: run.binding ? { principal: run.binding.principal, tools: run.binding.tools } : null
  };
}
