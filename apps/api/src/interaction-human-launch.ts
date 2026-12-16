import { newEntityId } from '@keeco/ids';
import {
  LeaseManager,
  ResourceManager,
  type BrowserDriverProvider,
  type InteractionStore,
  type Provider
} from '@keeco/interaction-runtime';
import { ClientPortError } from '@keeco/interaction-view';
import type { SessionPrincipal } from './session-auth.js';
import type { InteractionIdentityDirectory } from './interaction-compose.js';
import { computerGrantMessage, type KeeCoComputerGrant } from './interaction-availability.js';

export type HumanLaunchInput = (
  | {
      kind: 'browser';
      url: string;
      replacesResourceId?: string | undefined;
      restartOnly?: true | undefined;
    }
  | { kind: 'computer'; appRef: string; desktop?: never }
  | { kind: 'computer'; desktop: true; appRef?: never }
) & { sessionId?: string | undefined };
export type HumanInteractionPrincipal =
  | Pick<SessionPrincipal, 'accountId' | 'accountAuthentication'>
  | { kind: 'local-owner'; ownerId: string; tenantId: string; userId: string };
export interface HumanLaunchProvider {
  provider: Provider;
  nodeId: string;
  maxLive: number;
  desktop?: true;
}
/** Explicit human provisioning has session authority, never a fabricated agent run. */
export function createHumanInteractionLauncher(input: {
  store: InteractionStore;
  assertSession?(principal: HumanInteractionPrincipal, sessionId: string): Promise<void>;
  recordBrowserPage?(resourceId: string, url: string): Promise<void>;
  directory: InteractionIdentityDirectory;
  workspaceId: string;
  browser: HumanLaunchProvider | null;
  computer: HumanLaunchProvider | null;
  /** Account KeeCo grant for computer.open. Anything other than granted refuses before launch. */
  keecoGrant?: (accountId: string) => Promise<KeeCoComputerGrant>;
}) {
  let provisioningQueue: Promise<unknown> = Promise.resolve();
  return async (principal: HumanInteractionPrincipal, request: HumanLaunchInput) => {
    if (request.kind === 'browser' && request.restartOnly)
      throw new ClientPortError('view_not_negotiable', '请从原会话恢复网页。');
    const local = 'ownerId' in principal;
    const subjectId = local ? principal.ownerId : principal.accountId;
    const requireOwner = async () => {
      if (local) {
        if (
          input.directory.kind !== 'local-owner' ||
          (await input.directory.subjectOfUser(principal.userId)) !== subjectId
        )
          throw new ClientPortError('resource_use_forbidden', '本机访问已失效，请重新打开 KeeCo。');
      } else if (
        input.directory.kind !== 'account' ||
        !subjectId ||
        !principal.accountAuthentication ||
        (await input.directory.subjectOfAuthentication(principal.accountAuthentication)) !==
          subjectId
      ) {
        throw new ClientPortError('resource_use_forbidden', '账号会话已失效，请重新登录。');
      }
      if (!subjectId) throw new ClientPortError('resource_use_forbidden', '无法解析个人资源归属。');
      const owner = await input.directory.ownerContextOfSubject(subjectId);
      if (!owner) throw new ClientPortError('resource_use_forbidden', '无法解析个人资源归属。');
      if (local && (owner.userId !== principal.userId || owner.tenantId !== principal.tenantId))
        throw new ClientPortError('resource_use_forbidden', '本机资源归属不匹配。');
      return owner;
    };
    const desktop = request.kind === 'computer' && request.desktop === true;
    if (desktop && (!local || !input.computer?.desktop || request.appRef !== undefined))
      throw new ClientPortError('resource_use_forbidden', '只有本机用户可以连接当前桌面。');
    const owner = await requireOwner();
    if (request.sessionId) {
      if (!input.assertSession)
        throw new ClientPortError('not_implemented', '此主机尚未配置会话资源绑定。');
      await input.assertSession(principal, request.sessionId);
    }
    const selected = request.kind === 'browser' ? input.browser : input.computer;
    if (!selected) throw new ClientPortError('not_implemented', '此主机尚未配置该功能。');
    if (request.kind === 'computer') {
      let grant: KeeCoComputerGrant;
      try {
        grant = input.keecoGrant ? await input.keecoGrant(subjectId!) : 'unset';
      } catch {
        grant = 'unknown';
      }
      if (grant !== 'granted')
        throw new ClientPortError('resource_use_forbidden', computerGrantMessage(grant));
    }
    let caps;
    try {
      caps = await selected.provider.describe();
    } catch {
      throw new ClientPortError('view_not_negotiable', '执行设备当前不可达。');
    }
    if (caps.permissionStates.some((p) => !['granted', 'not_applicable'].includes(p.state)))
      throw new ClientPortError('view_not_negotiable', '请先完成此主机的系统权限设置。');
    if (!caps.available)
      throw new ClientPortError(
        'view_not_negotiable',
        caps.availabilityReason || '此主机的执行环境暂不可用。'
      );
    const manager = new ResourceManager({ store: input.store, provider: selected.provider });
    const resourceId = newEntityId();
    // Keep the capacity check and allocation together. A slow site can wait
    // for its response independently once its resource counts toward the limit.
    const allocation = provisioningQueue.then(async () => {
      const live = await input.store.countResourcesByNode(selected.nodeId, [
        'provisioning',
        'ready',
        'active',
        'draining',
        'quarantined'
      ]);
      if (live >= selected.maxLive)
        throw new ClientPortError(
          'view_not_negotiable',
          '此设备已达到并发上限，请先停止一个页面或应用。'
        );
      return manager.provision({
        scope: { tenantId: owner.tenantId, workspaceId: input.workspaceId },
        ownerSubjectId: subjectId!,
        exclusivityKey: null,
        spec: {
          resourceId,
          kind: request.kind,
          providerId: caps.providerId,
          providerVersion: caps.providerVersion,
          nodeId: selected.nodeId,
          launchMode: desktop ? 'attach' : 'isolated',
          ...(request.kind === 'computer' && request.appRef !== undefined
            ? { appRef: request.appRef }
            : {})
        }
      });
    });
    provisioningQueue = allocation.catch(() => {});
    const provisioned = await allocation;
    if (provisioned.status !== 'ready')
      throw new ClientPortError(
        'view_not_negotiable',
        '未能启动页面或应用，请查看设备状态后重试。'
      );
    try {
      await requireOwner();
      let url: string | undefined;
      if (request.kind === 'browser') {
        const browser = selected.provider as BrowserDriverProvider;
        browser.noteBinding(resourceId, {
          activationId: provisioned.binding.activationId,
          generation: provisioned.binding.generation
        });
        try {
          const navigation = await browser.navigate(provisioned.binding, request.url, {
            timeoutMs: 30_000,
            ...(local ? { waitUntil: 'commit' } : {})
          });
          url = /^https?:\/\//i.test(navigation.url) ? navigation.url : request.url;
        } catch (error) {
          if (error instanceof ClientPortError) throw error;
          throw new ClientPortError(
            'view_not_negotiable',
            '无法打开此网页，请检查网址、网络或访问权限后重试。'
          );
        }
      }
      await requireOwner();
      if (request.kind === 'computer' && (await input.keecoGrant?.(subjectId!)) !== 'granted')
        throw new ClientPortError('resource_use_forbidden', computerGrantMessage('revoked'));
      const takeover = await new LeaseManager({ store: input.store }).takeover({
        resourceId,
        subjectId: subjectId!,
        ttlMs: 300_000
      });
      if ('refused' in takeover)
        throw new ClientPortError('already_human_controlled', '未能取得该资源的控制权。');
      if (request.kind === 'browser' && !request.replacesResourceId && url)
        await input.recordBrowserPage?.(resourceId, url);
      if (request.sessionId) {
        await input.assertSession!(principal, request.sessionId);
        await input.store.associateSessionResource({
          sessionId: request.sessionId,
          resourceId,
          ownerSubjectId: subjectId!,
          now: new Date()
        });
      }
      return {
        resourceId,
        kind: request.kind,
        ...(desktop ? { desktop: true as const } : {}),
        ...(url ? { url } : {}),
        status: 'ready',
        fence: Number((await input.store.getResource(resourceId))!.fence),
        createdAt: provisioned.resource.createdAt,
        updatedAt: provisioned.resource.updatedAt
      };
    } catch (error) {
      await manager.close({ resourceId, reason: 'user_stop' }).catch(() => {});
      throw error;
    }
  };
}
