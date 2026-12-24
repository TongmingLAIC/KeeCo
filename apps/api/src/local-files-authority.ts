import { StandardPluginError } from '@keeco/plugin-platform';
import { withFileReadPolicy, type FileAdmission } from '@keeco/files';
import type { AuthorizationPortService, ResourceEvaluator } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { applicationPolicyCapability } from '@keeco/execution-plane';
import { executionValueDigest } from '@keeco/agent-runtime';
import { SqliteOwnerError } from '@keeco/storage';

const failure = (statusCode: number, message: string, code?: string) =>
  Object.assign(new Error(message), {
    statusCode,
    applicationPublicMessage: message,
    ...(code && { code })
  });
export function localFilesAuthority(options: {
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  owner(): Promise<{ ownerId: string; deviceId: string; tenantId: string; userId: string } | null>;
  hostProfile: 'desktop' | 'mobile';
  fence(): Promise<void>;
  policy<T>(ownerId: string, capability: string, action: () => Promise<T>): Promise<T>;
}): {
  admission: FileAdmission;
  evaluator: ResourceEvaluator;
  input<T>(
    scope: { tenantId: string; userId: string },
    validate: () => Promise<void>,
    action: () => Promise<T>,
    capability?: 'files.read' | 'files.import'
  ): Promise<T>;
} {
  return {
    async input(scope, validate, action, capability = 'files.read') {
      const owner = await options.owner();
      if (!owner || owner.tenantId !== scope.tenantId || owner.userId !== scope.userId)
        throw failure(403, '文件输入不属于当前本机所有者。');
      await validate();
      return options.policy(owner.ownerId, capability, async () => {
        await validate();
        const result = await action();
        await validate();
        await options.fence();
        return result;
      });
    },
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
          request.resource.type === 'files' &&
          request.resource.id === owner.ownerId;
        return allowed
          ? {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'files-local-owner-v1',
              expiresAt: null,
              obligations: [{ kind: 'audit' }]
            }
          : { effect: 'deny', decisionId: newEntityId(), reason: 'files_owner_required' };
      }
    },
    async admission(invocation, scope, capability, args, action) {
      try {
        const owner = await options.owner(),
          principal = invocation.principal;
        if (
          !owner ||
          scope.tenantId !== owner.tenantId ||
          scope.userId !== owner.userId ||
          !('scope' in principal)
        )
          throw failure(403, '当前设备无权访问此文件。');
        if (
          invocation.kind === 'agent'
            ? principal.kind !== 'agent-run' ||
              invocation.context.capabilityId !== capability ||
              invocation.context.argumentsDigest !== executionValueDigest(args)
            : principal.kind !== 'local-owner'
        )
          throw failure(403, '文件调用缺少受信主体或参数已变化。');
        if (options.hostProfile === 'mobile' && capability === 'files.manage')
          throw failure(403, '此设备仅支持浏览和预览文件。');
        // Previously prepared plugin calls must be reauthorized against the core service.
        if (
          invocation.kind === 'agent' &&
          (invocation.context.application || invocation.context.pluginComponent)
        )
          throw failure(409, '文件调用方式已变化，请重新发起任务。');
        const decision = await options.authorization.authorize({
          principal,
          action: 'application.invoke',
          resource: { type: 'files', id: owner.ownerId, scope: principal.scope },
          context: invocation.kind === 'agent' ? invocation.context : { operation: capability }
        });
        if (decision.effect !== 'allow') throw failure(403, '文件访问未获授权。');
        const needsRead =
          (capability !== 'files.read' &&
            applicationPolicyCapability(capability) === 'files.read') ||
          (capability === 'files.manage' &&
            (args.operation as { action?: string } | undefined)?.action === 'copy') ||
          args.requiresRead === true;
        const guardedAction = async () => {
          const result = await action();
          await options.fence();
          return result;
        };
        const invoke = () =>
          invocation.kind === 'agent' ? invocation.withCommitGuard(guardedAction) : guardedAction();
        if (capability === 'files.list' || capability === 'files.read')
          return withFileReadPolicy(
            capability,
            (permission, task) => options.policy(owner.ownerId, permission, task),
            invoke
          );
        const execute = () => options.policy(owner.ownerId, capability, invoke);
        return needsRead ? options.policy(owner.ownerId, 'files.read', execute) : execute();
      } catch (error) {
        if (
          error instanceof StandardPluginError &&
          ['conflict', 'owner_unavailable', 'unauthorized'].includes(error.code)
        )
          throw failure(409, '文件状态已变更，请重试。');
        if (error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed')
          throw failure(409, '文件状态或权限已变更，请重试。');
        throw error;
      }
    }
  };
}

export { coreFilesPermissionScope } from '@keeco/execution-plane/harness-portable';
