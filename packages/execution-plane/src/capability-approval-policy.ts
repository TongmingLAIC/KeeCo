import { toolPermissionRule } from '@keeco/contracts';
import type { RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import {
  permissionSource,
  retiredApplicationCall,
  type CapabilityPermissions
} from './capability-permissions-core.js';

/** Both local and server run drivers consume the same current account grants. */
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
        return offer.providerEnabled
          ? 'authorization-denied'
          : confirmation === 'confirmation-required'
            ? confirmation
            : 'authorization-required';
      if (offer.requiresConfirmation) return 'confirmation-required';
      // Installation grants access to the provider. The run mode still decides
      // whether this particular registered operation needs confirmation.
      if (offer.providerEnabled) {
        if (confirmation) return confirmation;
        // Preserve the authority check at dispatch even when this mode permits
        // the operation without a human answer.
        const effect = 'sideEffect' in definition ? definition.sideEffect : 'external-unknown';
        if (
          !offer.confirmationRequired &&
          toolPermissionRule({ mode: input.mode, sideEffect: effect }) === 'allow'
        )
          return 'persistent-grant';
        return null;
      }
      if (
        confirmation !== 'confirmation-required' &&
        (input.mode === 'on_demand' || input.mode === 'on_risk') &&
        ((offer.scope.kind === 'resources' &&
          offer.scope.recipient &&
          (await permissions.matchesTaskGrant(run, offer))) ||
          (await permissions.officeTaskAllows(run, definition.id, input.arguments)))
      )
        return 'session-owned';
      return confirmation;
    }
  };
}
