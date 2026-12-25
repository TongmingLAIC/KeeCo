import type { SessionToolEvidence } from '@keeco/agent-runtime/portable';
import type { RecordedResultOwner } from '@keeco/kernel-api';
import {
  authorizeSessionEvidenceCopy,
  authorizeSessionMaintenanceEvidenceCopy,
  type SessionEvidenceLineagePorts
} from './memory-evidence-lineage.js';
import type { SessionEvidenceOptions } from './session-evidence.js';
import {
  assertSessionMaintenanceEvidenceScope,
  assertSessionMaintenanceRequestScope,
  type SessionMaintenanceSourceAuthorizer
} from './session-maintenance-evidence.js';

type Decision = boolean | 'unsupported';

/** Who decides, on this host, about the recorded results of one owner. */
export interface RecordedResultAuthority {
  readonly owner: RecordedResultOwner;
  /** Results of earlier runs, read again for a run of the same conversation. */
  readonly history: SessionEvidenceOptions['authorizeSources'];
  /** The same results, read to look after the conversation outside any run. */
  readonly maintenance?: SessionMaintenanceSourceAuthorizer;
}

export const isRecordedReadback = (tool: string): boolean =>
  tool === 'agent.result' || tool === 'session.evidence.read';

const holds = (owner: RecordedResultOwner, tool: string): boolean =>
  owner.owns(tool) || (owner.mayOwn?.(tool) ?? false);
const heldByAny = (authorities: readonly RecordedResultAuthority[]) => (tool: string) =>
  authorities.some(({ owner }) => holds(owner, tool));

/** A copy stands on its original, so neither the copy nor its page is ever a grant. */
async function decide(
  evidence: readonly SessionToolEvidence[],
  authorities: readonly {
    owner: RecordedResultOwner;
    ask(entries: readonly SessionToolEvidence[]): Promise<readonly Decision[]>;
  }[],
  copy: (entry: SessionToolEvidence) => Promise<Decision>
): Promise<readonly Decision[]> {
  const results: Decision[] = evidence.map(() => 'unsupported');
  const granted: { kind: string; ask: (typeof authorities)[number]['ask']; indices: number[] }[] =
    [];
  const copies: SessionToolEvidence[] = [];
  let asked = 0;
  for (const { owner, ask } of authorities) {
    const { kind } = owner;
    const indices = evidence.flatMap(({ tool }, index) =>
      results[index] === 'unsupported' && holds(owner, tool) ? [index] : []
    );
    if (!indices.length) continue;
    asked++;
    const decisions = await ask(indices.map((index) => evidence[index]!));
    if (decisions.length !== indices.length) throw new Error(`${kind}_history_router_incomplete`);
    indices.forEach((index, position) => (results[index] = decisions[position]!));
    const kept = indices.filter((index) => results[index] === true);
    if (kept.length) granted.push({ kind, ask, indices: kept });
  }
  for (const [index, entry] of evidence.entries()) {
    if (!isRecordedReadback(entry.tool)) continue;
    asked++;
    results[index] = await copy(entry);
    if (results[index] === true) copies.push(entry);
  }
  // An earlier grant may have been withdrawn while a later owner was asked.
  if (asked > 1) {
    for (const { kind, ask, indices } of granted) {
      const decisions = await ask(indices.map((index) => evidence[index]!));
      if (decisions.length !== indices.length) throw new Error(`${kind}_history_router_incomplete`);
      if (decisions.some((decision) => decision !== true))
        throw new Error(`${kind}_history_source_changed`);
    }
    for (const entry of copies)
      if ((await copy(entry)) !== true) throw new Error('recorded_copy_source_changed');
  }
  return results;
}

export function recordedHistoryAuthorizer(
  authorities: readonly RecordedResultAuthority[],
  lineage: SessionEvidenceLineagePorts
): SessionEvidenceOptions['authorizeSources'] {
  return async (run, evidence, signal, ancestry, sourceScope) => {
    signal?.throwIfAborted();
    const results = await decide(
      evidence,
      authorities.map(({ owner, history }) => ({
        owner,
        ask: async (entries) => {
          const decisions = await history(run, entries, signal, ancestry, sourceScope);
          signal?.throwIfAborted();
          return decisions;
        }
      })),
      (entry) =>
        authorizeSessionEvidenceCopy(run, entry, lineage, heldByAny(authorities), signal, ancestry)
    );
    signal?.throwIfAborted();
    return results;
  };
}

/** Upkeep follows the same originals under the conversation's current owner. The run that made
 * them shows where they come from and lends no access. */
export function recordedMaintenanceAuthorizer(
  authorities: readonly RecordedResultAuthority[],
  lineage: SessionEvidenceLineagePorts
): SessionMaintenanceSourceAuthorizer {
  return async (request, evidence, signal, sourceScope, ancestry) => {
    const current = () => {
      signal?.throwIfAborted();
      assertSessionMaintenanceRequestScope(sourceScope, request);
      for (const entry of evidence)
        assertSessionMaintenanceEvidenceScope(sourceScope, request, entry);
    };
    current();
    const results = await decide(
      evidence,
      authorities.flatMap(({ owner, maintenance }) =>
        maintenance
          ? [
              {
                owner,
                ask: async (entries: readonly SessionToolEvidence[]) => {
                  const decisions = await maintenance(
                    request,
                    entries,
                    signal,
                    sourceScope,
                    ancestry
                  );
                  current();
                  return decisions;
                }
              }
            ]
          : []
      ),
      async (entry) => {
        const decision = await authorizeSessionMaintenanceEvidenceCopy(
          request,
          entry,
          lineage,
          heldByAny(authorities),
          signal,
          sourceScope,
          ancestry
        );
        current();
        return decision;
      }
    );
    current();
    return results;
  };
}
