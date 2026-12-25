import { isOfficeHistoryTool } from '@keeco/plugins/composition/libraries/documents/host/history-tools';
import { withDomainHistoryEvidence } from './domain-history-evidence.js';
import type { SessionEvidenceLineagePorts } from './memory-evidence-lineage.js';
import type { SessionEvidenceOptions } from './session-evidence.js';

/** Copies retain their original Office document authorization and ledger proof.
 * Wrap the existing multi-domain fallback: a nested fallback cannot receive
 * copies already classified as unsupported by an outer domain router. */
export function withOfficeHistoryEvidence(
  fallback: SessionEvidenceOptions['authorizeSources'],
  lineage: SessionEvidenceLineagePorts
): SessionEvidenceOptions['authorizeSources'] {
  return withDomainHistoryEvidence(
    fallback,
    fallback,
    lineage,
    isOfficeHistoryTool,
    'office_history'
  );
}
