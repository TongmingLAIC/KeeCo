import type { Principal, ResourceAuthority } from '@keeco/contracts';
import {
  isBindingIntact,
  requireDefaultAgentRuntimeDeepEqual,
  runDeadlineAt,
  type ExecutionPrincipal,
  type RunStore
} from '@keeco/agent-runtime/portable';
import { runPrincipalOf } from '@keeco/identity/portable';

const isDeepStrictEqual = (left: unknown, right: unknown) =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(left, right);

export interface RunIdentityReaderOptions {
  store: RunStore;
  hostAuthority: ResourceAuthority;
  proofActive: (principal: ExecutionPrincipal) => Promise<boolean>;
  now?: () => Date;
}

/** One source for sealed identity restoration; this does not grant any operation. */
export function runIdentitySource(options: RunIdentityReaderOptions) {
  const now = options.now ?? (() => new Date());
  const restore = async (runId: string) => {
    const run = await options.store.getRun(runId);
    if (
      !run ||
      run.id !== runId ||
      run.status !== 'running' ||
      run.barrier.active ||
      !run.binding ||
      !isBindingIntact(run.binding) ||
      !isDeepStrictEqual(run.input.principal, run.binding.principal)
    )
      return null;
    const accepted = run.binding.principal;
    const proof = accepted.accountAuthentication;
    const local = accepted.localOwnerAuthentication;
    if (
      accepted.subject.kind !== 'user' ||
      (options.hostAuthority === 'account'
        ? !proof || !!local
        : !local || !!proof || local.kind !== 'local-owner') ||
      accepted.tenantId !== run.tenantId ||
      accepted.workspaceId !== run.workspaceId ||
      !((runDeadlineAt(run) ?? Infinity) > now().getTime()) ||
      (run.input.sessionContext && !(await options.store.revalidateSessionRun?.(runId))?.ok) ||
      !(await options.proofActive(accepted))
    )
      return null;
    // Proof and membership checks may wait on another authority; re-read the ledger afterwards.
    const current = await options.store.getRun(runId);
    if (
      !current ||
      current.status !== 'running' ||
      current.barrier.active ||
      current.leaseGeneration !== run.leaseGeneration ||
      current.tenantId !== run.tenantId ||
      current.workspaceId !== run.workspaceId ||
      !isDeepStrictEqual(current.binding, run.binding) ||
      !isDeepStrictEqual(current.input.principal, accepted) ||
      !((runDeadlineAt(current) ?? Infinity) > now().getTime())
    )
      return null;
    const scope = { tenantId: run.tenantId, userId: accepted.subject.id };
    let initiator: Exclude<Principal, { kind: 'agent-run' }>;
    if (local) {
      initiator = {
        kind: 'local-owner',
        ownerId: local.ownerId,
        deviceId: local.deviceId,
        scope,
        proof: local.proof
      };
    } else if (proof?.kind === 'account-session') {
      initiator = {
        kind: 'account',
        accountId: proof.accountId,
        scope,
        proof: { kind: 'session', sessionId: proof.sessionId }
      };
    } else if (proof?.kind === 'device-resource') {
      initiator = {
        kind: 'device',
        deviceId: proof.deviceId,
        onBehalfOf: { kind: 'account', accountId: proof.accountId },
        proof: {
          kind: 'device',
          keyId: `${proof.deviceId}:${proof.generation}`,
          verifiedBy: 'device-registry'
        }
      };
    } else return null;
    return {
      run: current,
      sealed: { runId, delegationId: run.binding.bindingId, initiator, scope }
    };
  };
  const principalOf = runPrincipalOf(async (runId) => (await restore(runId))?.sealed ?? null);
  return { restore, principalOf };
}

/** Identity reading must not require external-application credentials or register an evaluator. */
export function createRunPrincipalReader(options: RunIdentityReaderOptions) {
  return runIdentitySource(options).principalOf;
}
