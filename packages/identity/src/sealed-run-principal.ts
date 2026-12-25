import type { Principal } from '@keeco/contracts';

/** 运行主体只从已封存的账本恢复。授权端口在每次使用时校验委托范围和撤销状态。 */
export interface SealedRunAuthorization {
  readonly runId: string;
  readonly delegationId: string;
  readonly initiator: Exclude<Principal, { kind: 'agent-run' }>;
  readonly scope: { readonly tenantId: string; readonly userId: string };
}

export type RunAuthorizationSource = (runId: string) => Promise<SealedRunAuthorization | null>;

export function runPrincipalOf(
  source: RunAuthorizationSource
): (runId: string) => Promise<Principal | null> {
  return async (runId: string) => {
    const sealed = await source(runId);
    if (!sealed || sealed.runId !== runId) return null;
    return {
      kind: 'agent-run',
      runId: sealed.runId,
      delegationId: sealed.delegationId,
      initiator: sealed.initiator,
      scope: { tenantId: sealed.scope.tenantId, userId: sealed.scope.userId }
    };
  };
}
