import { StandardPluginError } from '@keeco/plugin-platform';
import type { LocalPluginAdmission } from '../../../composition/local-authority-contracts.js';
import type { ContactAdmission } from '../personal.js';
import type { AuthorizationPortService, ResourceEvaluator } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { SqliteOwnerError } from '@keeco/storage';

const failure = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, applicationPublicMessage: message });

/** The original device, installation and policy authorities fence contact content use. */
export function localDirectoryAuthority(options: {
  plugin(): LocalPluginAdmission;
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  owner(): Promise<{
    ownerId: string;
    deviceId: string;
    userId: string;
    tenantId: string;
  } | null>;
  policy<T>(ownerId: string, capability: string, action: () => Promise<T>): Promise<T>;
}): { admission: ContactAdmission; evaluator: ResourceEvaluator } {
  return {
    evaluator: {
      authority: 'device',
      async evaluate(request) {
        const owner = await options.owner(),
          principal = request.principal;
        const allowed =
          owner &&
          principal.kind === 'local-owner' &&
          principal.ownerId === owner.ownerId &&
          principal.deviceId === owner.deviceId &&
          principal.scope.userId === owner.userId &&
          principal.scope.tenantId === owner.tenantId &&
          request.action === 'application.invoke' &&
          request.resource.type === 'directory' &&
          request.resource.id === owner.ownerId;
        return allowed
          ? {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'directory-local-owner-v1',
              expiresAt: null,
              obligations: [{ kind: 'audit' }]
            }
          : { effect: 'deny', decisionId: newEntityId(), reason: 'directory_owner_required' };
      }
    },
    async admission(invocation, ownerId, capability, action) {
      try {
        const owner = await options.owner(),
          principal = invocation.principal;
        if (!owner || owner.ownerId !== ownerId || !('scope' in principal))
          throw failure(403, '当前设备无权访问此通讯录。');
        if (
          invocation.kind === 'agent'
            ? principal.kind !== 'agent-run' || invocation.context.capabilityId !== capability
            : principal.kind !== 'local-owner'
        )
          throw failure(403, '通讯录调用缺少受信主体。');
        const actor = {
          tenantId: owner.tenantId,
          subjectId: owner.userId,
          subjectKind: 'user' as const
        };
        const admitted =
          invocation.kind === 'agent'
            ? invocation.context.pluginComponent
            : await options.plugin().resolve(actor);
        if (!admitted) throw failure(409, '通讯录暂不可用，请在插件中心查看状态或重试。');
        await options.plugin().assert(actor, admitted);
        const decision = await options.authorization.authorize({
          principal,
          action: 'application.invoke',
          resource: { type: 'directory', id: ownerId, scope: principal.scope },
          context: invocation.kind === 'agent' ? invocation.context : { operation: capability }
        });
        if (decision.effect !== 'allow') throw failure(403, '通讯录访问未获授权。');
        return (await options
          .plugin()
          .withCommit(actor, admitted, () =>
            options.policy(ownerId, capability, () =>
              invocation.kind === 'agent' ? invocation.withCommitGuard(action) : action()
            )
          )) as Awaited<ReturnType<typeof action>>;
      } catch (error) {
        if (
          (error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed') ||
          (error instanceof StandardPluginError &&
            ['conflict', 'owner_unavailable', 'unauthorized'].includes(error.code))
        )
          throw failure(409, '通讯录状态或权限已变更，请重试。');
        throw error;
      }
    }
  };
}
