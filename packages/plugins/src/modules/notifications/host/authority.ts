import { StandardPluginError } from '@keeco/plugin-platform';
import type { LocalPluginAdmission } from '../../../composition/local-authority-contracts.js';
import type { NotificationAdmission } from '@keeco/notification-service';
import type { AuthorizationPortService, ResourceEvaluator } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { executionValueDigest } from '@keeco/agent-runtime';
import { SqliteOwnerError } from '@keeco/storage';
import { isDeepStrictEqual } from 'node:util';

const failure = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, notificationPublicMessage: message });
export function localNotificationsAuthority(options: {
  plugin(): LocalPluginAdmission;
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  owner(): Promise<{ ownerId: string; deviceId: string; tenantId: string; userId: string } | null>;
  policy<T>(ownerId: string, capability: string, action: () => Promise<T>): Promise<T>;
}): { admission: NotificationAdmission; evaluator: ResourceEvaluator } {
  return {
    evaluator: {
      authority: 'device',
      async evaluate(request) {
        const owner = await options.owner(),
          p = request.principal;
        const allowed =
          owner &&
          p.kind === 'local-owner' &&
          p.ownerId === owner.ownerId &&
          p.deviceId === owner.deviceId &&
          p.scope.tenantId === owner.tenantId &&
          p.scope.userId === owner.userId &&
          request.action === 'application.invoke' &&
          request.resource.type === 'notifications' &&
          request.resource.id === owner.ownerId;
        return allowed
          ? {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'notifications-local-owner-v1',
              expiresAt: null,
              obligations: [{ kind: 'audit' }]
            }
          : { effect: 'deny', decisionId: newEntityId(), reason: 'notifications_owner_required' };
      }
    },
    async admission(invocation, scope, capability, args, action) {
      try {
        // Capture authorization inputs before any host await. In particular, a
        // caller must not replace an agent envelope with a human envelope and
        // thereby skip its original dispatch commit guard.
        const expected = structuredClone({
          kind: invocation.kind,
          principal: invocation.principal,
          context: invocation.kind === 'agent' ? invocation.context : undefined,
          scope,
          args
        });
        const commit = invocation.kind === 'agent' ? invocation.withCommitGuard : undefined;
        const unchanged = () => {
          if (
            !isDeepStrictEqual(expected, {
              kind: invocation.kind,
              principal: invocation.principal,
              context: invocation.kind === 'agent' ? invocation.context : undefined,
              scope,
              args
            }) ||
            commit !== (invocation.kind === 'agent' ? invocation.withCommitGuard : undefined)
          )
            throw failure(403, '通知调用主体或参数已变化，请重试。');
        };
        const checked = async <T>(task: () => Promise<T>): Promise<T> => {
          unchanged();
          const result = await task();
          unchanged();
          return result;
        };
        const owner = await checked(() => options.owner()),
          principal = expected.principal;
        if (
          !owner ||
          scope.tenantId !== owner.tenantId ||
          scope.userId !== owner.userId ||
          !('scope' in principal)
        )
          throw failure(403, '当前设备无权访问此通知。');
        if (
          expected.kind === 'agent'
            ? principal.kind !== 'agent-run' ||
              typeof commit !== 'function' ||
              expected.context?.capabilityId !== capability ||
              expected.context?.argumentsDigest !== executionValueDigest(expected.args)
            : principal.kind !== 'local-owner'
        )
          throw failure(403, '通知调用缺少受信主体或参数已变化。');
        const actor = {
          tenantId: owner.tenantId,
          subjectId: owner.userId,
          subjectKind: 'user' as const
        };
        if (expected.context?.application)
          throw failure(409, '应用调用方式已移除，请重新发起任务。');
        const admitted =
          expected.kind === 'agent'
            ? expected.context?.pluginComponent
            : await checked(() => options.plugin().resolve(actor));
        if (admitted) await checked(() => options.plugin().assert(actor, admitted));
        if (!admitted) throw failure(409, '通知暂不可用，请在插件中心查看状态或重试。');
        const decision = await checked(() =>
          options.authorization.authorize({
            principal,
            action: 'application.invoke',
            resource: { type: 'notifications', id: owner.ownerId, scope: principal.scope },
            context: expected.context ?? { operation: capability }
          })
        );
        if (decision.effect !== 'allow') throw failure(403, '通知访问未获授权。');
        return (await checked(() =>
          options.plugin().withCommit(actor, admitted, async () => {
            return checked(() =>
              options.policy(owner.ownerId, capability, () =>
                checked(() =>
                  commit ? commit.call(invocation, () => checked(action)) : checked(action)
                )
              )
            );
          })
        )) as Awaited<ReturnType<typeof action>>;
      } catch (error) {
        if (
          error instanceof StandardPluginError &&
          ['conflict', 'owner_unavailable', 'unauthorized'].includes(error.code)
        )
          throw failure(409, '通知状态已变更，请在插件中心查看状态后重试。');
        if (error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed')
          throw failure(409, '通知状态或权限已变更，请重试。');
        throw error;
      }
    }
  };
}
