import type { DocumentConsumerGuard } from '@keeco/document';
import { StandardPluginError } from '@keeco/plugin-platform';
import type { LocalPluginAuthority } from './local-plugin-authority.js';
import type { AuthorizationPortService, ResourceEvaluator } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { executionValueDigest } from '@keeco/agent-runtime';
import { SqliteOwnerError } from '@keeco/storage';
import {
  OfficeServiceError,
  documentApplicationPermissions,
  parseInvocation,
  type OfficeServiceOptions
} from '@keeco/office';

type Scope = { tenantId: string; userId: string };
const denied = (message: string) =>
  Object.assign(new OfficeServiceError('permission_denied', message), {
    statusCode: 403,
    applicationPublicMessage: message
  });
const unavailable = () =>
  Object.assign(
    new OfficeServiceError('unavailable', '文档暂不可用，请在插件中心查看状态或重试。'),
    {
      statusCode: 503,
      applicationPublicMessage: '文档暂不可用，请在插件中心查看状态或重试。'
    }
  );

/** Admission adapts trusted callers to the original Office/Document ports. */
export function localDocumentsAuthority(options: {
  beforePublish?(runId: string): Promise<void>;
  plugin(): LocalPluginAuthority;
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  owner(): Promise<{ ownerId: string; deviceId: string; tenantId: string; userId: string } | null>;
  hostProfile: 'desktop' | 'mobile';
  fence(): Promise<void>;
  policy<T>(ownerId: string, capability: string, action: () => Promise<T>): Promise<T>;
  fileInput<T>(scope: Scope, validate: () => Promise<void>, action: () => Promise<T>): Promise<T>;
}): {
  guard: NonNullable<OfficeServiceOptions['invocationGuard']>;
  evaluator: ResourceEvaluator;
  input: DocumentConsumerGuard;
} {
  return {
    async input(actor, operation, validate, action) {
      const owner = await options.owner();
      if (!owner || owner.tenantId !== actor.tenantId || owner.userId !== actor.userId)
        throw denied('文档不属于当前本机所有者。');
      await validate();
      if (options.hostProfile === 'mobile' && (operation === 'edit' || operation === 'create'))
        throw denied('此设备仅支持浏览和预览文档。');
      const pluginActor = {
        tenantId: owner.tenantId,
        subjectId: owner.userId,
        subjectKind: 'user' as const
      };
      const admitted = await options.plugin().resolve(pluginActor);
      if (!admitted) throw unavailable();
      const work = () =>
        options.policy(owner.ownerId, 'documents.read', async () => {
          const invoke = async () => {
            await validate();
            const value = await action();
            await validate();
            await options.fence();
            return value;
          };
          return operation === 'read'
            ? invoke()
            : options.policy(owner.ownerId, `documents.${operation}`, invoke);
        });
      return options.plugin().withCommit(pluginActor, admitted, work);
    },
    evaluator: {
      authority: 'device',
      async evaluate(request) {
        const owner = await options.owner(),
          p = request.principal;
        return owner &&
          p.kind === 'local-owner' &&
          p.ownerId === owner.ownerId &&
          p.deviceId === owner.deviceId &&
          p.scope.tenantId === owner.tenantId &&
          p.scope.userId === owner.userId &&
          request.action === 'application.invoke' &&
          request.resource.type === 'documents' &&
          request.resource.id === owner.ownerId
          ? {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'documents-local-owner-v1',
              expiresAt: null,
              obligations: [{ kind: 'audit' }]
            }
          : { effect: 'deny', decisionId: newEntityId(), reason: 'documents_owner_required' };
      }
    },
    async guard(context, operation, args, action) {
      try {
        const invocation = context.application,
          owner = await options.owner();
        if (
          !invocation ||
          !owner ||
          context.actor.tenantId !== owner.tenantId ||
          context.actor.userId !== owner.userId
        )
          throw denied('文档调用缺少受信本机所有者。');
        const principal = invocation.principal;
        if (!('scope' in principal)) throw denied('文档调用缺少受信范围。');
        let capability = `office.${operation}`;
        if (invocation.kind === 'agent') {
          const original = context.applicationArguments;
          if (
            context.source !== 'model' ||
            principal.kind !== 'agent-run' ||
            !original ||
            invocation.context.argumentsDigest !== executionValueDigest(original)
          )
            throw denied('文档调用缺少原生派发证明。');
          capability = String(invocation.context.capabilityId);
          const requested =
            capability === 'office.use' ? original.operation : capability.slice('office.'.length);
          if (
            !(capability === 'office.use' || capability === `office.${operation}`) ||
            typeof requested !== 'string'
          )
            throw denied('文档操作与原生派发不一致。');
          // The original Session target may narrow a selected edit into a proposal.
          if (
            requested !== operation &&
            !(
              capability === 'office.use' &&
              requested === 'transact' &&
              operation === 'propose' &&
              context.reviews?.length
            )
          )
            throw denied('文档操作超出原生派发范围。');
          const sealed = parseInvocation(requested, JSON.stringify(original.arguments));
          if (
            capability !== 'office.use' &&
            executionValueDigest(sealed.args) !== executionValueDigest(args)
          )
            throw denied('文档参数与原生派发不一致。');
        } else if (
          invocation.kind !== 'human' ||
          principal.kind !== 'local-owner' ||
          context.source !== 'human'
        ) {
          throw denied('文档调用缺少受信人端来源。');
        }
        if (
          options.hostProfile === 'mobile' &&
          ![
            'capabilities',
            'inspect',
            'render',
            'listproposals',
            'listtemplates',
            'listthemes',
            'listbrands',
            'getdefaults',
            'previewtemplate',
            'open',
            'export',
            'setdefaults'
          ].includes(operation)
        )
          throw denied('此设备仅支持浏览和预览文档。');
        const validate = async () => {
          context.signal?.throwIfAborted();
          const decision = await options.authorization.authorize({
            principal,
            action: 'application.invoke',
            resource: { type: 'documents', id: owner.ownerId, scope: principal.scope },
            context: invocation.kind === 'agent' ? invocation.context : { operation: capability }
          });
          if (decision.effect !== 'allow') throw denied('文档访问未获授权。');
        };
        const pluginActor = {
          tenantId: owner.tenantId,
          subjectId: owner.userId,
          subjectKind: 'user' as const
        };
        if (invocation.kind === 'agent' && invocation.context.application) throw unavailable();
        const admitted =
          invocation.kind === 'agent'
            ? invocation.context.pluginComponent
            : await options.plugin().resolve(pluginActor);
        if (!admitted) throw unavailable();
        await options.plugin().assert(pluginActor, admitted);
        await validate();
        const dependencies = documentApplicationPermissions(operation, args);
        if (
          invocation.kind === 'agent' &&
          dependencies.some((permission) =>
            ['documents.create', 'documents.edit', 'documents.export', 'documents.review'].includes(
              permission
            )
          )
        )
          await options.beforePublish?.(invocation.principal.runId);
        const policy = (index: number): ReturnType<typeof action> => {
          const dependency = dependencies[index];
          if (dependency)
            return dependency === 'files.read'
              ? options.fileInput(context.actor, validate, () => policy(index + 1))
              : options.policy(owner.ownerId, dependency, () => policy(index + 1));
          const work = async () => {
            await validate();
            const result = await action();
            // Mutations commit under the original run, application and policy
            // guards below. Re-authorizing their old content scope AFTER commit
            // can reject this call's own new revision and lose a durable receipt.
            // Reads still recheck authority before releasing content.
            if (!dependencies.some((p) => p !== 'documents.read' && p !== 'files.read')) {
              await validate();
              await options.fence();
            }
            return result;
          };
          return invocation.kind === 'agent' ? invocation.withCommitGuard(work) : work();
        };
        return await options.plugin().withCommit(pluginActor, admitted, () => policy(0));
      } catch (error) {
        if (
          (error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed') ||
          (error instanceof StandardPluginError &&
            ['conflict', 'owner_unavailable', 'unauthorized'].includes(error.code))
        )
          throw new OfficeServiceError('version_conflict', '文档状态或权限已变更，请重试。');
        if (error instanceof OfficeServiceError) throw error;
        if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 403)
          throw denied('此文档或来源文件权限已关闭。');
        throw error;
      }
    }
  };
}
