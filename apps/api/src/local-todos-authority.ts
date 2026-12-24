import { StandardPluginError } from '@keeco/plugin-platform';
import type { LocalPluginAuthority } from './local-plugin-authority.js';
import type { TodoAdmission } from '@keeco/plugins/composition/libraries/tasks';
import type { AuthorizationPortService, ResourceEvaluator } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { SqliteOwnerError } from '@keeco/storage';
import { isDeepStrictEqual } from 'node:util';

const failure = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, todoPublicMessage: message });
/** Same device authorization and installation/policy commit authorities as other builtins. */
export function localTodosAuthority(options: {
  plugin(): Pick<LocalPluginAuthority, 'resolve' | 'assert' | 'withCommit'>;
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  owner: () => Promise<{
    ownerId: string;
    deviceId: string;
    userId: string;
    tenantId: string;
  } | null>;
  policy<T>(ownerId: string, capability: string, action: () => Promise<T>): Promise<T>;
}): { admission: TodoAdmission; evaluator: ResourceEvaluator } {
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
          request.resource.type === 'todos' &&
          request.resource.id === owner.ownerId;
        return allowed
          ? {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'todos-local-owner-v1',
              expiresAt: null,
              obligations: [{ kind: 'audit' }]
            }
          : { effect: 'deny', decisionId: newEntityId(), reason: 'todos_owner_required' };
      }
    },
    async admission(invocation, ownerId, capability, action) {
      try {
        const expected = structuredClone({
          kind: invocation.kind,
          principal: invocation.principal,
          context: invocation.kind === 'agent' ? invocation.context : undefined
        });
        const commit = invocation.kind === 'agent' ? invocation.withCommitGuard : undefined;
        const checked = async <T>(task: () => Promise<T>): Promise<T> => {
          const unchanged = () => {
            if (
              !isDeepStrictEqual(expected, {
                kind: invocation.kind,
                principal: invocation.principal,
                context: invocation.kind === 'agent' ? invocation.context : undefined
              }) ||
              commit !== (invocation.kind === 'agent' ? invocation.withCommitGuard : undefined)
            )
              throw failure(403, '待办调用主体已变化，请重试。');
          };
          unchanged();
          const result = await task();
          unchanged();
          return result;
        };
        const owner = await checked(() => options.owner()),
          principal = expected.principal;
        if (!owner || owner.ownerId !== ownerId || !('scope' in principal))
          throw failure(403, '当前设备无权访问此待办。');
        if (
          expected.kind === 'agent'
            ? principal.kind !== 'agent-run' ||
              typeof commit !== 'function' ||
              expected.context?.capabilityId !== capability
            : principal.kind !== 'local-owner'
        )
          throw failure(403, '待办调用缺少受信主体。');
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
        if (!admitted) throw failure(409, '待办暂不可用，请在插件中心查看状态或重试。');
        const decision = await checked(() =>
          options.authorization.authorize({
            principal,
            action: 'application.invoke',
            resource: { type: 'todos', id: ownerId, scope: principal.scope },
            // The reminder pump scans every 15s. Mark its bare operation so the
            // port coalesces repeated allows instead of growing the audit table.
            context:
              expected.context ??
              (expected.kind === 'background'
                ? { operation: capability, backgroundScan: true }
                : { operation: capability })
          })
        );
        if (decision.effect !== 'allow') throw failure(403, '待办访问未获授权。');
        return (await checked(() =>
          options
            .plugin()
            .withCommit(actor, admitted, () =>
              checked(() =>
                options.policy(ownerId, capability, () =>
                  checked(() =>
                    commit ? commit.call(invocation, () => checked(action)) : checked(action)
                  )
                )
              )
            )
        )) as Awaited<ReturnType<typeof action>>;
      } catch (error) {
        if (
          error instanceof StandardPluginError &&
          ['conflict', 'owner_unavailable', 'unauthorized'].includes(error.code)
        )
          throw failure(409, '待办状态已变更，请在插件中心查看状态后重试。');
        if (error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed')
          throw failure(409, '待办状态或权限已变更，请重新打开后重试。');
        throw error;
      }
    }
  };
}
