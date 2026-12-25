import { requireCollaboration } from '../collaboration-bridge.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { readDisabledConnectionModules } from '@keeco/connections';
import { operationScopes, type FeishuWorkSettings, type Principal } from '@keeco/contracts';
import { credentialKey } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import type { RunLedgerScope } from './run-ledger.js';

export type WorkActor = { ownerId: string; tenantId: string; userId: string };
export type AccountSelection = Pick<FeishuWorkSettings, 'installationId' | 'connectionId'>;
type PrincipalOfOwner = Extract<Principal, { kind: 'local-owner' }>;
type Grant = {
  active: boolean;
  id: string;
  principal: PrincipalOfOwner;
  capability: string;
  verify: () => Promise<void>;
};
const catalog = {
  approval: ['approval.instances.get', 'approval.tasks.query'],
  group: ['im.chats.get']
} as const;
type CatalogRead = (typeof catalog)[keyof typeof catalog][number];
const allowed = {
  search: ['im-v1-chat-search'],
  group: ['discover', 'catalog-read'],
  chat: ['im-v1-message-list', 'im-v1-message-get'],
  message: ['im-v1-message-get'],
  mail: ['mail-v1-user-mailbox-message-list', 'mail-v1-user-mailbox-message-get'],
  approval: ['discover', 'catalog-read'],
  form: ['read-instance'],
  budget: ['read-sheet-range']
} as const;
type ReadKind = keyof typeof allowed;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class WorkSourceError extends Error {}
export function rateLimited(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    (String(error.code).includes('rate_limit') ||
      (error.code === 'connector_invocation_failed' && /99991400|请求过于频繁/.test(error.message)))
  );
}
export function canSkipItem(error: unknown) {
  return (
    error instanceof z.ZodError ||
    error instanceof WorkSourceError ||
    (error instanceof Error &&
      'code' in error &&
      error.code === 'connector_invocation_failed' &&
      !rateLimited(error))
  );
}
function requireAccess(condition: unknown, message: string): asserts condition {
  if (!condition) throw new WorkSourceError(message);
}

/** An installed read is valid only inside the original invocation and for its exact resource. */
export function createWorkAuthority(d: RunLedgerScope) {
  const grants = new AsyncLocalStorage<Grant>();
  const domain = 'feishu-work-review';
  const dispose = d.runtime.context.authorization.evaluator(domain, {
    authority: 'device',
    async evaluate(request) {
      const grant = grants.getStore();
      const decisionId = newEntityId();
      if (
        !grant?.active ||
        request.action !== 'application.invoke' ||
        request.resource.id !== grant.id ||
        !isDeepStrictEqual(request.principal, grant.principal) ||
        !isDeepStrictEqual(request.resource.scope, grant.principal.scope) ||
        request.context?.operation !== grant.capability ||
        request.context.capabilityId !== grant.capability
      )
        return { effect: 'deny', decisionId, reason: 'feishu_review_grant_required' };
      await grant.verify();
      if (!grant.active)
        return { effect: 'deny', decisionId, reason: 'feishu_review_grant_expired' };
      return {
        effect: 'allow',
        decisionId,
        policyVersion: 'feishu-review-v1',
        expiresAt: null,
        obligations: [{ kind: 'audit' }, { kind: 'egress-check', dataClasses: ['enterprise-read'] }]
      };
    }
  });
  d.app.addHook('onClose', async () => dispose());

  return async function open(
    settings: AccountSelection & Pick<FeishuWorkSettings, 'purchase'>,
    actor: WorkActor,
    signal: AbortSignal,
    cursors: Record<string, string>,
    revalidate: () => Promise<void>
  ) {
    signal.throwIfAborted();
    const { connections } = d.runtime.context;
    const service = connections?.invocation;
    const management = connections?.management;
    const collaborationApplication = requireCollaboration();
    const provider = connections?.registry.providerOf(collaborationApplication.id);
    const credentials = d.credentialStore;
    const currentCore = d.connectionCoreStore;
    requireAccess(
      service && credentials && management && provider && currentCore,
      '请先安装并启用飞书。'
    );
    const core = currentCore;
    const scope = { tenantId: actor.tenantId, userId: actor.userId };
    const user = {
      tenantId: actor.tenantId,
      subjectId: actor.userId,
      subjectKind: 'user' as const
    };
    const binding = await d.feishuPlugin.resolve(user, settings.installationId);
    requireAccess(binding, '飞书安装已变更，请重新选择。');
    const primary = await d.localExecutionPrincipal(scope);
    const principal = { ...primary.localOwnerAuthentication, scope };
    requireAccess(principal.ownerId === actor.ownerId, '当前账号无权访问此订阅。');
    const bound = new Set<string>();

    async function identity(appIdentity: boolean) {
      signal.throwIfAborted();
      await revalidate();
      const owner = await d.owners.current();
      requireAccess(
        owner &&
          owner.ownerId === actor.ownerId &&
          owner.deviceId === principal.deviceId &&
          owner.tenantId === actor.tenantId &&
          owner.userId === actor.userId &&
          d.runtime.context.connections === connections &&
          connections.invocation === service &&
          connections.registry.providerOf(collaborationApplication.id) === provider,
        '当前账号或飞书服务已更换。'
      );
      await d.feishuPlugin.assert(user, binding!);
      const id = appIdentity ? settings.purchase?.connectionId : settings.connectionId;
      requireAccess(id, '缺少飞书连接。');
      if (!bound.has(id)) {
        await management!.authorizeConnection(principal, id, 'connection.bind');
        bound.add(id);
      }
      const row = await core.connectionOf(id);
      requireAccess(
        row?.status === 'active' &&
          row.connectionId === id &&
          row.tenantId === scope.tenantId &&
          row.userId === scope.userId &&
          row.providerId === collaborationApplication.id &&
          row.providerAppId &&
          row.externalAccountId &&
          row.expiresAt &&
          Number.isFinite(Date.parse(row.expiresAt)) &&
          (appIdentity
            ? row.authMethod === 'client-credentials'
            : ['oauth-pkce', 'device-code'].includes(row.authMethod)),
        appIdentity ? '请重新连接飞书应用身份。' : '请重新授权飞书个人连接。'
      );
      const external = await core.externalAccountOf(row.externalAccountId);
      const app = await core.appOf(row.providerAppId);
      requireAccess(
        external?.tenantKey &&
          external.id === row.externalAccountId &&
          external.providerAppId === row.providerAppId &&
          external.providerId === collaborationApplication.id &&
          app?.status === 'active' &&
          app.appId === row.providerAppId &&
          app.providerId === collaborationApplication.id &&
          (app.appType === 'personal'
            ? app.tenantId === actor.tenantId &&
              app.owner?.kind === 'local-owner' &&
              app.owner.id === actor.ownerId
            : app.appType === 'product' && !appIdentity) &&
          (appIdentity
            ? app.clientType === 'confidential' &&
              app.secretRef === credentialKey('provider-app', app.appId) &&
              external.subject === 'app:' + app.clientId &&
              row.grantedScopes.includes('tenant:tenant:readonly')
            : /^ou_[\w-]+$/.test(external.subject)),
        '飞书账号、组织或本机应用身份不匹配。'
      );
      const saved = await credentials!.readRecord(scope.tenantId, credentialKey('connection', id));
      requireAccess(
        z
          .object({
            tenant: z.literal(external.tenantKey),
            subject: z.literal(external.subject),
            identity: appIdentity
              ? z.object({
                  kind: z.literal('app'),
                  clientId: z.literal(app.clientId),
                  tenantKey: z.literal(external.tenantKey)
                })
              : z.undefined()
          })
          .safeParse(saved).success,
        '飞书凭据主体已变更，请重新授权。'
      );
      // Access tokens rotate. Pin the authority behind the token, not its credential revision.
      const pin = digest([
        principal.ownerId,
        binding,
        id,
        row.providerAppId,
        app.clientId,
        app.updatedAt,
        row.authMethod,
        row.externalAccountId,
        external.subject,
        external.tenantKey
      ]);
      const key = appIdentity ? 'appIdentity' : 'userIdentity';
      requireAccess(!cursors[key] || cursors[key] === pin, '飞书连接或安装已更换，请重新预览。');
      cursors[key] = pin;
      signal.throwIfAborted();
      return { row, clientId: app.clientId, subject: external.subject, tenant: external.tenantKey };
    }
    const userIdentity = await identity(false);

    async function check(kind: ReadKind, currentOnly = false) {
      const enterprise = kind === 'form' || kind === 'budget';
      const who = await identity(enterprise);
      if (enterprise) {
        await identity(false);
        requireAccess(
          who.row.providerAppId === userIdentity.row.providerAppId &&
            who.clientId === userIdentity.clientId &&
            who.tenant === userIdentity.tenant,
          '采购预审需要与本人同一飞书应用、同一组织的应用身份。'
        );
      }
      const { row } = who;
      if (currentOnly)
        requireAccess(
          Date.parse(row.expiresAt!) > Date.now(),
          '飞书授权已过期，请刷新或重新连接。'
        );
      const connectorId =
        kind === 'form'
          ? 'feishu-approvals-enterprise'
          : kind === 'budget'
            ? 'feishu-data-enterprise'
            : 'feishu-mcp';
      const disabled = await readDisabledConnectionModules(
        credentials!,
        scope.tenantId,
        row.connectionId,
        undefined,
        provider!.hooks.defaultDisabledModules,
        provider!.hooks.defaultModuleParent
      );
      for (const op of allowed[kind]) {
        const operation = service!.operationOf(connectorId, op);
        const module = provider!.hooks.permissionModule?.(op, connectorId);
        requireAccess(
          operation?.effect === 'none' &&
            (!module || !disabled.includes(module)) &&
            (!row.enabledOperations.length || row.enabledOperations.includes(op)) &&
            operationScopes(operation, row.grantedScopes).every((s) =>
              row.grantedScopes.includes(s)
            ),
          '请检查飞书连接的读取权限和已启用操作（' + op + '）。'
        );
      }
      if (kind === 'approval' || kind === 'group') {
        for (const name of catalog[kind]) {
          const entry = collaborationApplication.catalog.find((t) => t.name === name);
          requireAccess(
            entry?.risk === 'read' &&
              !disabled.includes(entry.id) &&
              entry.scopes.some(
                (group) => group.length && group.every((s) => row.grantedScopes.includes(s))
              ),
            kind === 'approval'
              ? '请开启飞书审批任务及实例读取权限。'
              : '请开启飞书群聊信息读取权限，以验证会话类型。'
          );
        }
      }
      if (kind === 'chat' || kind === 'message')
        requireAccess(
          row.grantedScopes.includes('im:message.group_msg:get_as_user'),
          '请授权以本人身份读取飞书群消息。'
        );
      signal.throwIfAborted();
      return { row, connectorId };
    }

    async function personal(
      kind: 'chat' | 'message' | 'mail' | 'approval' | 'group' | 'search',
      args: Record<string, unknown>,
      name?: CatalogRead
    ) {
      const operationId = name
        ? 'catalog-read'
        : kind === 'mail' && 'path' in args
          ? 'mail-v1-user-mailbox-message-get'
          : allowed[kind][0];
      const { row, connectorId } = await check(kind);
      const verify = async () => {
        await check(kind);
      };
      const result = await service!.invokeApplicationRead({
        principal,
        scope,
        connectorId,
        connectionId: row.connectionId,
        operationId,
        input: name ? { name, arguments: args } : { arguments: args },
        signal,
        validateResourceAuthority: verify
      });
      await check(kind, true);
      return z.object({ structuredContent: z.record(z.string(), z.unknown()) }).parse(result.output)
        .structuredContent;
    }
    async function enterprise(kind: 'form' | 'budget', input: Record<string, string>) {
      const { row, connectorId } = await check(kind);
      const operationId = allowed[kind][0];
      const operation = service!.operationOf(connectorId, operationId);
      requireAccess(operation?.effect === 'none', '此飞书读取操作不可用。');
      const capability = connectorId + '.' + operationId;
      const id = digest([binding, scope, row.connectionId, settings.purchase, capability, input]);
      const verify = async () => {
        await check('approval', true);
        await check(kind);
      };
      const grant = { active: true, id, capability, principal, verify };
      const result = await grants
        .run(grant, () =>
          service!.invokeInstalledApplication({
            scope,
            invocation: { kind: 'background', principal },
            capability,
            resource: { type: domain, id, scope },
            connectorId,
            operationId,
            operationVersion: operation.version,
            connectionId: row.connectionId,
            input,
            signal,
            validateResourceAuthority: async ({ connection }) => {
              requireAccess(
                connection.connectionId === row.connectionId &&
                  connection.providerAppId === row.providerAppId &&
                  connection.externalAccountId === row.externalAccountId,
                '飞书应用授权已变更。'
              );
              await verify();
            }
          })
        )
        .finally(() => {
          grant.active = false;
        });
      await check(kind, true);
      await check('approval', true);
      return result.output;
    }
    return { subject: userIdentity.subject, personal, enterprise, check };
  };
}
export type WorkAccess = Awaited<ReturnType<ReturnType<typeof createWorkAuthority>>>;
