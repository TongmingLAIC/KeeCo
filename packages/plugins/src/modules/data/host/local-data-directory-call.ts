import { isDeepStrictEqual } from 'node:util';
import type { CapabilityPermissions } from '../../../libraries/evidence/source-scopes.js';
import {
  dataDirectoryCompletion,
  dataDirectorySchema,
  type DataDirectoryCompletion
} from '@keeco/plugins/data';

type ApplicationDependencyParent = Parameters<
  CapabilityPermissions['assertApplicationDependency']
>[1];
type Origin = Extract<ApplicationDependencyParent['origin'], { kind: 'executing' }>;
/** Lives only in the original dispatch's AsyncLocalStorage scope. Its facts are
 * supplied by the actual directory owner, never by a model or another receipt. */
export function createDataDirectoryCallCompletion(
  runId: string,
  parent: ApplicationDependencyParent,
  signal: AbortSignal
) {
  const original = structuredClone(parent);
  let active = true;
  let facts: DataDirectoryCompletion | null = null;
  const check = () => {
    signal.throwIfAborted();
    if (!active) throw new Error('data_directory_call_expired');
  };
  return {
    complete(result: object) {
      check();
      const proof = dataDirectoryCompletion(result);
      if (
        !proof ||
        facts ||
        original.capability !== 'data.directory.sync' ||
        original.origin.kind !== 'executing'
      )
        throw new Error('data_directory_call_invalid');
      const args = dataDirectorySchema.parse(original.arguments);
      if (
        proof.invocation.operationId !== runId ||
        proof.projectPath !== args.projectPath ||
        proof.recursive !== args.recursive ||
        proof.dryRun !== args.dryRun ||
        proof.invocation.collectionId !== args.collectionId
      )
        throw new Error('data_directory_call_invalid');
      facts = proof;
    },
    peek(
      candidateRunId: string,
      capability: string,
      args: Record<string, unknown>,
      origin: Origin
    ) {
      check();
      if (
        candidateRunId !== runId ||
        capability !== original.capability ||
        !isDeepStrictEqual(origin, original.origin) ||
        !isDeepStrictEqual(
          dataDirectorySchema.parse(args),
          dataDirectorySchema.parse(original.arguments)
        )
      )
        throw new Error('data_directory_call_invalid');
      return facts;
    },
    close() {
      active = false;
    }
  };
}
