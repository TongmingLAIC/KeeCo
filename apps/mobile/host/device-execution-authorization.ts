import type { RunRecord } from '@keeco/agent-runtime/portable';
import type { InteractionStore } from '@keeco/interaction-runtime';
import type { CapabilityPermissions } from '@keeco/execution-plane/harness-portable';
import { sha256Hex } from '@keeco/contracts/sha256';
import { permissionDigest } from '@keeco/plugin-permissions';
import type { DeviceExecutionRequest } from '../src/trusted-device-execution.js';

/** Resolves an already-declared native tool invocation. Never populated by native or UI claims. */
export interface DeviceExecutionCall {
  runId: string;
  callId: string;
  arguments: Record<string, unknown>;
}
export function createDeviceExecutionAuthorizer(input: {
  permissions: Pick<CapabilityPermissions, 'assertApplicationCall'>;
  store: Pick<InteractionStore, 'getResource' | 'getLease' | 'currentActivation' | 'getOperation'>;
  runs: {
    getRun(id: string): Promise<RunRecord | null>;
    revalidateSessionRun(id: string): Promise<{ ok: boolean }>;
  };
  resolveCall(request: DeviceExecutionRequest): Promise<DeviceExecutionCall | null>;
  now?: () => number;
}) {
  return async (request: DeviceExecutionRequest, _stage: 'node-execute' | 'publish') => {
    if (request.operation === 'human-act' || request.operation === 'human-observe')
      throw new Error('device_human_authority_required');
    const binding = request.operation === 'act' ? request.envelope.binding : request.binding;
    const resourceId = binding.resourceId;
    const resource = await input.store.getResource(resourceId);
    if (
      !resource ||
      resource.kind !== 'computer' ||
      resource.launchSpec.providerId !== 'android-device'
    )
      throw new Error('device_resource_unavailable');
    if (binding) {
      const activation = await input.store.currentActivation(resourceId);
      if (
        !activation ||
        activation.id !== binding.activationId ||
        Number(activation.generation) !== binding.generation ||
        resource.nodeId !== binding.nodeId ||
        resource.launchSpec.providerVersion !== binding.providerVersion ||
        binding.providerId !== 'android-device'
      )
        throw new Error('device_binding_stale');
    }
    // Cleanup must remain possible after revocation. It grants no observation or input.
    if (request.operation === 'close') return;
    const call = await input.resolveCall(request);
    const run = call ? await input.runs.getRun(call.runId) : null;
    if (
      !call ||
      !run ||
      !(await input.runs.revalidateSessionRun(run.id)).ok ||
      run.input.principal?.localOwnerAuthentication?.ownerId !== resource.ownerSubjectId ||
      run.tenantId !== resource.scope.tenantId ||
      run.workspaceId !== resource.scope.workspaceId
    )
      throw new Error('device_call_authority_required');
    const capability = `computer.${request.operation}`;
    if (request.operation === 'open') {
      if (
        resource.status !== 'provisioning' ||
        permissionDigest(resource.launchSpec) !== permissionDigest(request.spec) ||
        (call.arguments.appRef ?? null) !== (request.spec.appRef ?? null)
      )
        throw new Error('device_launch_scope_mismatch');
    } else {
      const envelope = request.envelope;
      const now = (input.now ?? Date.now)();
      const lease = await input.store.getLease(envelope.leaseId);
      if (
        !lease ||
        lease.status !== 'active' ||
        lease.mode !== 'agent' ||
        lease.holder.kind !== 'run' ||
        lease.holder.runId !== run.id ||
        envelope.runId !== run.id ||
        envelope.subjectId !== resource.ownerSubjectId ||
        lease.resourceId !== resource.id ||
        lease.activationId !== binding!.activationId ||
        lease.fence !== resource.fence ||
        BigInt(envelope.fence) !== resource.fence ||
        !['ready', 'active'].includes(resource.status) ||
        resource.quiescentPending ||
        Date.parse(lease.deadlineAt) <= now ||
        Date.parse(envelope.deadline) <= now
      )
        throw new Error('device_lease_stale');
      if (request.operation === 'act') {
        const operation = await input.store.getOperation(envelope.operationId);
        if (
          !operation ||
          operation.state !== 'executing' ||
          operation.runId !== run.id ||
          operation.resourceId !== resource.id ||
          operation.leaseId !== lease.id ||
          operation.fence !== resource.fence ||
          operation.invocationId !== envelope.invocationId ||
          operation.nodeId !== binding!.nodeId ||
          operation.argsDigest !== envelope.argsDigest ||
          operation.argsDigest !== sha256Hex(JSON.stringify(request.action)) ||
          Date.parse(operation.deadlineAt) <= now ||
          permissionDigest(call.arguments.action) !== permissionDigest(request.action)
        )
          throw new Error('device_operation_mismatch');
      } else if (permissionDigest(call.arguments) !== permissionDigest(request.request)) {
        throw new Error('device_observation_scope_mismatch');
      }
    }
    await input.permissions.assertApplicationCall(run, capability, call.arguments, call.callId);
  };
}
