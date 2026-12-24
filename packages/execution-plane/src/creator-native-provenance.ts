import type { RunStore } from '@keeco/agent-runtime';
import type { Principal } from '@keeco/contracts';
import { CreatorError, type CreatorCreationContext } from '@keeco/creator-runtime';
import {
  creatorCreationArgumentsSchema,
  type CreatorNativeCreationReader
} from '@keeco/plugins/composition/libraries/authoring/creator';
import { createToolCreationProvenanceReader } from './tool-creation-provenance.js';

/** Current identity comes from the original run authority, independent of modelOrigin. */
export function createCreatorNativeProvenanceReader(options: {
  store: RunStore;
  principalOf(runId: string): Promise<Principal | null>;
}): CreatorNativeCreationReader {
  return async (input) => {
    const read = createToolCreationProvenanceReader({
      ...options,
      schema: input.schema ?? creatorCreationArgumentsSchema,
      ...(input.schema ? { compatibleSchemas: [creatorCreationArgumentsSchema] } : {}),
      capabilityId: `${input.commandName.replaceAll('-', '_')}_create`,
      errorCode: 'creator_creation_execution_unverifiable',
      requireSession: true
    });
    const captured = await read(input);
    const initiator = captured.principal.initiator;
    let creator: CreatorCreationContext['subject']['creator'];
    let deviceId: string | null = null;
    if (initiator.kind === 'account') creator = { kind: 'account', id: initiator.accountId };
    else if (initiator.kind === 'local-owner') {
      creator = { kind: 'local-owner', id: initiator.ownerId };
      deviceId = initiator.deviceId;
    } else if (initiator.kind === 'device' && initiator.onBehalfOf.kind === 'account') {
      creator = { kind: 'account', id: initiator.onBehalfOf.accountId };
      deviceId = initiator.deviceId;
    } else throw new CreatorError('creator_creation_identity_invalid');
    return Object.freeze({
      subject: Object.freeze({
        scope: Object.freeze(structuredClone(captured.principal.scope)),
        creator: Object.freeze(creator),
        deviceId
      }),
      source: captured.execution.evidence,
      assertCurrent: captured.execution.assertCurrent
    });
  };
}
