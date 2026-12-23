import type { AgentContextStrategy } from '@keeco/agent-context';
import type { RunStore } from '@keeco/agent-runtime';
import {
  createOfficeEvidenceAuthorizer,
  officeHistoryFact,
  officeHistoryInspectionView,
  officeHistoryView
} from '@keeco/plugins/composition/libraries/documents/host/history';
import type { Pool } from 'pg';
import { authorizeOfficeUse } from '@keeco/plugins/composition/libraries/documents/session-authority';
import { postgresEngine } from '@keeco/storage';
import type { SessionEvidenceReader } from './session-evidence.js';
import { sessionResultHistoryStrategy } from './session-result-history.js';
export * from '@keeco/plugins/composition/libraries/documents/host/history';

/** The host supplies current sealed-run authorization; Office owns receipt interpretation. */
export function officeEvidenceAuthorizer(
  pool: Pool | null,
  documents: Parameters<typeof createOfficeEvidenceAuthorizer>[0],
  authorize: Parameters<typeof createOfficeEvidenceAuthorizer>[1] = (invocation) => {
    if (!pool) throw new Error('office_history_authority_unavailable');
    return authorizeOfficeUse(postgresEngine(pool, { detached: true }), invocation);
  },
  ...ports: [
    Parameters<typeof createOfficeEvidenceAuthorizer>[2]?,
    Parameters<typeof createOfficeEvidenceAuthorizer>[3]?,
    Parameters<typeof createOfficeEvidenceAuthorizer>[4]?,
    Parameters<typeof createOfficeEvidenceAuthorizer>[5]?
  ]
) {
  return createOfficeEvidenceAuthorizer(documents, authorize, ...ports);
}

export function officeHistoryStrategy(
  runs: Pick<RunStore, 'getRun' | 'getHistorySource'>,
  evidenceReader: SessionEvidenceReader
): AgentContextStrategy {
  return createOfficeHistoryStrategy(runs, evidenceReader, 'office-history-v1');
}

export function officeHistoryFactsStrategy(
  runs: Pick<RunStore, 'getRun' | 'getHistorySource'>,
  evidenceReader: SessionEvidenceReader
): AgentContextStrategy {
  return createOfficeHistoryStrategy(runs, evidenceReader, 'office-history-v2');
}

export function officeHistoryInspectionStrategy(
  runs: Pick<RunStore, 'getRun' | 'getHistorySource'>,
  evidenceReader: SessionEvidenceReader
): AgentContextStrategy {
  return createOfficeHistoryStrategy(runs, evidenceReader, 'office-history-v3');
}

function createOfficeHistoryStrategy(
  runs: Pick<RunStore, 'getRun' | 'getHistorySource'>,
  evidenceReader: SessionEvidenceReader,
  version: 'office-history-v1' | 'office-history-v2' | 'office-history-v3'
): AgentContextStrategy {
  return sessionResultHistoryStrategy(runs, evidenceReader, {
    version,
    receipt: (evidence) =>
      (version === 'office-history-v3' ? officeHistoryInspectionView(evidence) : null) ??
      officeHistoryView(evidence),
    ...(version !== 'office-history-v1' ? { fact: officeHistoryFact } : {}),
    budgeted: version === 'office-history-v3'
  });
}
