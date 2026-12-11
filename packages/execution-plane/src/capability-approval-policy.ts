import type { RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import {
  permissionSource,
  retiredApplicationCall,
  type CapabilityPermissions
} from './capability-permissions-core.js';

/** Both local and server run drivers enforce the current resource and session policy. */
export function withCapabilityApprovalPolicy(
  base: ToolApprovalPolicy,
  store: Pick<RunStore, 'getRun'>,
  permissions: CapabilityPermissions
): ToolApprovalPolicy {
  return {
    async waiver(input) {
      const run = await store.getRun(input.runId);
      if (retiredApplicationCall(input.capabilityId, run)) return 'authorization-denied';
      const confirmation = await base.waiver(input);
      if (confirmation === 'authorization-denied') return confirmation;
      let definition = permissions.definition(input.capabilityId, run ?? undefined);
      if (!definition) {
        const pin = run?.binding?.tools.find((tool) => tool.capability === input.capabilityId);
        if (!pin || !(pin.plugin || pin.component || pin.cordis)) return confirmation;
        const operation = input.arguments.operation;
        if (typeof operation !== 'string' || !pin.operations.includes(operation))
          return 'authorization-denied';
        const declarations = permissions
          .definitions()
          .filter((item) => item.capability === pin.capability);
        if (
          !declarations.length &&
          pin.plugin &&
          !pin.component &&
          !pin.cordis &&
          !pin.sessionPlugin &&
          run?.tenantId === input.tenantId &&
          run.input.principal &&
          (run.binding?.agent || run.binding?.agentDebug)
        ) {
          // Published and debug agents can bind an installed provider directly.
          // The execution authority revalidates its installation and operation
          // grant at dispatch. Apply the run's approval mode to this call.
          return confirmation;
        }
        const candidate = declarations.find(
          (item) => 'operation' in item && item.operation === operation
        );
        definition = candidate && permissions.definition(candidate.id, run ?? undefined);
        if (!definition) return 'authorization-denied';
      }
      if (!run || run.tenantId !== input.tenantId || !run.input.principal)
        return 'authorization-required';
      const offer = await permissions.offer(run, definition.id, input.arguments);
      if (!offer) return 'authorization-denied';
      if (
        !(await permissions.allows(
          permissionSource(run.input.principal),
          offer,
          run,
          input.arguments
        ))
      )
        return offer.scope.kind === 'resources' && offer.scope.recipient
          ? confirmation === 'confirmation-required'
            ? confirmation
            : 'authorization-required'
          : 'authorization-denied';
      if (offer.requiresConfirmation) return 'confirmation-required';
      if (
        confirmation !== 'confirmation-required' &&
        (await permissions.taskCoversOperation(run, offer, input.arguments))
      )
        return 'session-owned';
      // Whether the operation still needs a person is the permission policy's to say.
      return confirmation;
    }
  };
}
