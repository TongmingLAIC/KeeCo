import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { UserRecord } from '@keeco/identity';
import {
  ExecutionBindingAuthority,
  type DispatchClaim,
  type DispatchRevalidation,
  type ExecutionBindingAuthorityDeps,
  type ExecutionPrincipal,
  type SubmissionResolver,
  type DispatchRevalidator
} from '@keeco/agent-runtime';

/**
 * E01 execution-binding ASSEMBLY (the domain compiler lives in
 * @keeco/agent-runtime's ExecutionBindingAuthority so HTTP, WS and worker
 * consumers share one admission semantics — Codex round-4). This module keeps
 * exactly what belongs to the API edge:
 * - the official Cordis plugin/service that mounts the authority on the
 *   platform runtime context (task rule 8: app.ts wires dependencies only);
 * - principal derivation from HTTP sessions / WS upgrades.
 *
 * O06: the domain adapters (identity → account liveness, agent lifecycle +
 * candidate configuration → release pins, model-gateway → authorized
 * resolution, skills → verified revisions, artifacts → skill byte access,
 * service-account liveness) moved to @keeco/execution-plane so the API and
 * the independent worker assemble the SAME admission semantics from one
 * module; they are re-exported here to keep this module's surface stable.
 *
 * The dispatch-time model client lives in @keeco/model-gateway
 * (createDispatchModelClient, E01 round-5) so an independent worker reuses
 * the final-resolution/seal-check rule via core imports; the API only
 * assembles its dependencies.
 *
 * Fail-closed everywhere: a missing authority refuses its runs; the echo dev
 * stand-in exists only in the trusted-local profile (no identity, no resolver).
 */
export {
  accountAuthorityOf,
  agentPinAuthorityOf,
  artifactsSkillAccess,
  modelAuthorityOf,
  serviceAccountLivenessAuthorityOf,
  skillAuthorityOf,
  type ServiceAccountLivenessFacts,
  type ServiceAccountLivenessPort
} from '@keeco/execution-plane';

// ---------------------------------------------------------------------------
// Cordis plugin (official mounting; the authority is the domain object)
// ---------------------------------------------------------------------------

declare module '@keeco/cordis' {
  interface Context {
    executionBinding: ExecutionBindingService;
  }
}

export type ExecutionBindingDeps = ExecutionBindingAuthorityDeps;

/**
 * Thin service shell: the compile/admission logic is the domain authority in
 * the agent-runtime package; this service only mounts it on the runtime
 * context so every consumer (HTTP routes, WS commands, worker recovery)
 * resolves through the same instance.
 */
export class ExecutionBindingService
  extends Service
  implements SubmissionResolver, DispatchRevalidator
{
  private readonly authority: ExecutionBindingAuthority;

  constructor(ctx: Context, deps: ExecutionBindingDeps) {
    super(ctx, 'executionBinding');
    this.authority = new ExecutionBindingAuthority(deps);
  }

  resolveForSubmission(input: Parameters<SubmissionResolver['resolveForSubmission']>[0]) {
    return this.authority.resolveForSubmission(input);
  }

  withBindingCommitGuard<T>(
    binding: Parameters<ExecutionBindingAuthority['withBindingCommitGuard']>[0],
    task: () => Promise<T>,
    options?: Parameters<ExecutionBindingAuthority['withBindingCommitGuard']>[2]
  ): Promise<T> {
    return this.authority.withBindingCommitGuard(binding, task, options);
  }

  availableAutomaticTools(
    ...args: Parameters<ExecutionBindingAuthority['availableAutomaticTools']>
  ) {
    return this.authority.availableAutomaticTools(...args);
  }

  catalogInstructionsFor(
    ...args: Parameters<ExecutionBindingAuthority['catalogInstructionsFor']>
  ): ReturnType<ExecutionBindingAuthority['catalogInstructionsFor']> {
    return this.authority.catalogInstructionsFor(...args);
  }

  catalogReferenceFor(
    ...args: Parameters<ExecutionBindingAuthority['catalogReferenceFor']>
  ): ReturnType<ExecutionBindingAuthority['catalogReferenceFor']> {
    return this.authority.catalogReferenceFor(...args);
  }

  referenceFor(
    ...args: Parameters<ExecutionBindingAuthority['referenceFor']>
  ): ReturnType<ExecutionBindingAuthority['referenceFor']> {
    return this.authority.referenceFor(...args);
  }

  instructionsFor(...args: Parameters<ExecutionBindingAuthority['instructionsFor']>) {
    return this.authority.instructionsFor(...args);
  }

  revalidateForDispatch(claim: DispatchClaim): Promise<DispatchRevalidation> {
    return this.authority.revalidateForDispatch(claim);
  }
}

export const executionBindingPlugin: Plugin.Object<ExecutionBindingDeps> = {
  name: 'keeco-execution-binding',
  apply(ctx: Context, deps: ExecutionBindingDeps) {
    new ExecutionBindingService(ctx, deps);
  }
};

// ---------------------------------------------------------------------------
// Principal derivation (server-side facts; client bodies never supply these)
// ---------------------------------------------------------------------------

export function httpExecutionPrincipal(
  session: {
    user: Pick<UserRecord, 'tenantId' | 'id'>;
    accountAuthentication?: ExecutionPrincipal['accountAuthentication'];
  },
  scope: { workspaceId: string }
): ExecutionPrincipal {
  return {
    ...(session.accountAuthentication
      ? { accountAuthentication: session.accountAuthentication }
      : {}),
    tenantId: session.user.tenantId,
    workspaceId: scope.workspaceId,
    subject: { kind: 'user', id: session.user.id },
    source: 'http-session',
    delegatedBy: null
  };
}

export function wsExecutionPrincipal(
  session: {
    user: Pick<UserRecord, 'tenantId' | 'id'>;
    accountAuthentication?: ExecutionPrincipal['accountAuthentication'];
  },
  scope: { workspaceId: string }
): ExecutionPrincipal {
  return {
    ...(session.accountAuthentication
      ? { accountAuthentication: session.accountAuthentication }
      : {}),
    tenantId: session.user.tenantId,
    workspaceId: scope.workspaceId,
    subject: { kind: 'user', id: session.user.id },
    source: 'ws-session',
    delegatedBy: null
  };
}
