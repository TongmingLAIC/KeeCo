import type { RecordedResultOwner } from '@keeco/kernel-api';
import type { ResourceUses } from '@keeco/agent-runtime/portable';
import type { RecordedResultFacts } from '@keeco/session/portable';
import contributions from './bindings/result.owner.js';
import { sessionToolRole } from './session-policy.js';

const owners: readonly RecordedResultOwner[] = contributions;
if (new Set(owners.map(({ kind }) => kind)).size !== owners.length)
  throw new Error('Duplicate owner of recorded results');

export const recordedResultProducts = owners.flatMap(({ products }) =>
  products ? [products] : []
);

export const recordedResultOwner = (tool: string): RecordedResultOwner | undefined =>
  owners.find((owner) => owner.owns(tool));

/** Joins what a host supplies for a kind to its owner. A release without the plugin has neither. */
export const withRecordedResultOwners = <T extends object>(
  supplied: Readonly<Record<string, T | undefined>>
): (T & { readonly owner: RecordedResultOwner })[] =>
  owners.flatMap((owner) => {
    const own = supplied[owner.kind];
    return own ? [{ ...own, owner }] : [];
  });

/** What the ledger keeps beside a receipt. */
export const recordedResourceUses: ResourceUses = (tool, args, result) =>
  recordedResultOwner(tool)?.uses?.(tool, args, result) ?? [];

const source = (tool: string) => owners.find((owner) => owner.owns(tool) || owner.retired?.(tool));

/** What a Session asks about the results in its history. */
export const recordedResultFacts: RecordedResultFacts = {
  aggregatesReads: (tool) => sessionToolRole(tool) === 'scriptReader',
  withholdsFailure(tool) {
    const owner = source(tool);
    return owner !== undefined && !owner.keepsFailures;
  },
  reference: (tool, result) => source(tool)?.reference?.(tool, result)
};

/** Every kind that has to be asked about a result, whether or not it turns out to own it. */
export const recordedResultCandidates = (tool: string): readonly RecordedResultOwner[] =>
  owners.filter((owner) => owner.owns(tool) || owner.mayOwn?.(tool));
