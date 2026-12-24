import { registerInteractionComputerUseStatusRoute } from './interaction-computer-use.js';
import { startComputerFrames } from './interaction-computer-frames.js';
import { routeInteractionHumanPort } from './interaction-human-port.js';
import { computerGrantMessage } from './interaction-availability.js';
import { registerLocalWebsocket } from './local-websocket.js';
import type { FastifyInstance } from 'fastify';
import type { LocalOwnerSession } from '@keeco/identity';
import type { RunStore } from '@keeco/agent-runtime';
import { canResumeInteractionRun } from './interaction-compose.js';
import { BrowserHumanPort, BrowserFrameSource } from '@keeco/browser-use';
import { LeaseManager, ResourceManager, activationBinding } from '@keeco/interaction-runtime';
import {
  ClientPortError,
  ClientPortService,
  ViewGateway,
  FrameHub,
  ControlChannel
} from '@keeco/interaction-view';
import type { mountLocalBuiltinTools } from './local-builtin-tools.js';
import { type InteractionRouteOptions } from './interaction-routes.js';
import { INTERACTION_VIEW_PATH, INTERACTION_VIEW_PROTOCOL } from './interaction-ws.js';
import {
  createHumanInteractionLauncher,
  type HumanInteractionPrincipal
} from './interaction-human-launch.js';
import { readSessionToken } from './session-auth.js';
import type { ProductDomains } from './shared-domains.js';

/** Personal-local composition of the same browser driver, view lanes and control leases. */
export function mountLocalInteraction(
  app: FastifyInstance,
  product: Pick<ProductDomains, 'interaction' | 'interactionView'>,
  local: Awaited<ReturnType<typeof mountLocalBuiltinTools>>,
  workspaceId: string,
  resolve: (token: string) => Promise<LocalOwnerSession | null>,
  cookieName: string,
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  assertSession?: (principal: HumanInteractionPrincipal, sessionId: string) => Promise<void>,
  afterHandback?: InteractionRouteOptions['afterHandback'],
  beforeTakeover?: InteractionRouteOptions['beforeTakeover'],
  locateWorkflowForm?: InteractionRouteOptions['locateWorkflowForm'],
  prepareWorkflowReturn?: InteractionRouteOptions['prepareWorkflowReturn'],
  isWorkflowReturnPrepared?: InteractionRouteOptions['isWorkflowReturnPrepared']
) {
  const { interactionStore: store, browser, computer, attachments } = local,
    provider = browser?.provider;
  const gateway = new ViewGateway(),
    hub = new FrameHub(),
    leases = new LeaseManager({ store });
  const isComputer = async (id: string) => (await store.getResource(id))?.kind === 'computer';
  const guard = async (input: { subjectId: string; resourceId: string }) => {
    if (await isComputer(input.resourceId)) {
      if (computer) return computer.guard(input);
    } else if (browser) return browser.service.resourceUseGuard(input);
    return {
      refused: { code: 'authorization_revoked', message: '电脑操作不可用。', recovery: 'stop' }
    };
  };
  const human = routeInteractionHumanPort(
    store,
    provider ? new BrowserHumanPort({ store, provider, useGuard: guard }) : null,
    computer
      ? new BrowserHumanPort({
          store,
          provider: computer.provider,
          native: true,
          useGuard: guard,
          prepareAction: (action, envelope) =>
            computer.provider.prepareHumanAction(action, envelope)
        })
      : null
  );
  const stopComputerFrames =
    computer &&
    startComputerFrames({
      store,
      provider: computer.provider,
      attachments,
      hub,
      authorize: async (subjectId, resourceId) =>
        !('refused' in (await guard({ subjectId, resourceId }))),
      onError: () => app.log.warn('电脑操作窗口预览失败')
    });
  const removeComputerRevocation = computer?.onRevoked(async (id) => {
    const resource = await store.getResource(id);
    if (resource) gateway.fenceMoved(id, Number(resource.fence));
    hub.fenceMoved(id, true);
  });
  registerInteractionComputerUseStatusRoute(app, {
    localDirectory: local.directory,
    computerUse: computer
      ? {
          driverBinary: computer.binary.binaryPath,
          driverVersion: '1.0.0',
          driverSha256: computer.binary.sha256
        }
      : null,
    driverFailure: null,
    get plugin() {
      return computer?.available() ? computer : null;
    },
    composeBlockers: [],
    ...(computer ? { setting: computer.setting } : {})
  });
  if (!human) return;
  const control = new ControlChannel(store, human, human);
  const frames = provider
    ? new BrowserFrameSource(
        {
          store,
          provider,
          attachments,
          useGuard: guard,
          guardRecheckIntervalMs: 1000,
          viewerDemand: hub
        },
        hub
      )
    : null;
  const binding = async (id: string) => {
    const r = await store.getResource(id),
      a = await store.currentActivation(id);
    if (!r || !a) throw new Error('browser activation unavailable');
    return activationBinding(r, a);
  };
  frames?.start();
  app.addHook('preClose', async () => {
    removeComputerRevocation?.();
    await stopComputerFrames?.();
    await frames?.stop();
  });
  const launch = createHumanInteractionLauncher({
    ...(assertSession ? { assertSession } : {}),
    store,
    recordBrowserPage: (resourceId, url) => local.browserPages.record(resourceId, null, url),
    directory: local.directory,
    workspaceId,
    browser: provider ? { provider, nodeId: local.nodeId, maxLive: local.maxLive } : null,
    ...(computer ? { keecoGrant: computer.grant } : {}),
    computer: computer
      ? { provider: computer.provider, nodeId: computer.nodeId, maxLive: 1, desktop: true }
      : null
  });
  product.interaction({
    protocolVersion: { major: 1, minor: 0 },
    ...(computer
      ? {
          apps: (subjectId: string) =>
            computer.withOpen(async () => {
              const access = await computer.grant(subjectId);
              if (access !== 'granted')
                throw new ClientPortError('resource_use_forbidden', computerGrantMessage(access));
              const apps = await computer.provider.applications();
              if ((await computer.grant(subjectId)) !== 'granted')
                throw new ClientPortError(
                  'resource_use_forbidden',
                  computerGrantMessage('revoked')
                );
              return apps;
            })
        }
      : {}),
    ...(afterHandback ? { afterHandback } : {}),
    ...(prepareWorkflowReturn ? { prepareWorkflowReturn } : {}),
    ...(isWorkflowReturnPrepared ? { isWorkflowReturnPrepared } : {}),
    ...(beforeTakeover ? { beforeTakeover } : {}),
    ...(locateWorkflowForm && assertSession
      ? {
          locateWorkflowForm: async (principal, input) => {
            await assertSession({ kind: 'local-owner', ...principal }, input.sessionId);
            return locateWorkflowForm(principal, input);
          }
        }
      : {}),
    associateSession: async (principal, resourceId, sessionId) => {
      if (!assertSession || !('ownerId' in principal))
        throw new ClientPortError('resource_use_forbidden', '会话资源绑定不可用。');
      await assertSession(principal, sessionId);
      const resource = await store.getResource(resourceId);
      if (!resource || resource.ownerSubjectId !== principal.ownerId)
        throw new ClientPortError('resource_use_forbidden', '无法访问此资源。');
      const admission = await guard({ subjectId: principal.ownerId, resourceId });
      if ('refused' in admission)
        throw new ClientPortError('resource_use_forbidden', '资源访问已失效。');
      if (resource.kind === 'computer' && resource.launchSpec.launchMode === 'attach') {
        const sessions = await store.listResourceSessions(principal.ownerId, resourceId);
        if (sessions.some((id) => id !== sessionId))
          throw new ClientPortError('resource_use_forbidden', '桌面连接仅限原会话使用。');
      }
      await store.associateSessionResource({
        sessionId,
        resourceId,
        ownerSubjectId: principal.ownerId,
        now: new Date()
      });
      if (resource.kind === 'computer') computer?.activeResources.set(sessionId, resourceId);
    },
    launch: async (principal, request) => {
      if (request.kind === 'computer') {
        if (!computer) throw new ClientPortError('not_implemented', '此主机尚未配置电脑操作。');
        const opened = await computer.withOpen(() => launch(principal, request));
        if (request.sessionId) computer.activeResources.set(request.sessionId, opened.resourceId);
        return opened;
      }
      if (!request.replacesResourceId) return launch(principal, request);
      if (!('ownerId' in principal) || !request.sessionId || !assertSession)
        throw new ClientPortError('resource_use_forbidden', '无法访问此会话。');
      await assertSession(principal, request.sessionId);
      const access = await guard({
        subjectId: principal.ownerId,
        resourceId: request.replacesResourceId
      });
      if ('refused' in access)
        throw new ClientPortError('resource_use_forbidden', access.refused.message);
      return local.browserPages.manual(
        request.replacesResourceId,
        principal.ownerId,
        request.sessionId,
        request.url,
        (url) => launch(principal, { ...request, url, restartOnly: undefined }),
        request.restartOnly
      );
    },
    portFor: (subjectId) =>
      new ClientPortService({
        store,
        leases,
        gateway,
        control,
        subjectId,
        context: {
          canResumeRun: (runId) =>
            canResumeInteractionRun(
              runs,
              local.directory,
              runId,
              subjectId,
              local.activeBrowsers,
              computer?.activeResources
            ),
          authorizeResourceUse: guard,
          nativePresentation: async (id, interactive, expiresAt) =>
            (await isComputer(id))
              ? null
              : provider
                ? provider.nativePresentation(await binding(id), interactive, expiresAt)
                : null,
          browserPage: local.browserPages.presentation,
          closeResource: async (resourceId) => {
            const selected = (await isComputer(resourceId)) ? computer?.provider : provider;
            if (!selected) return { confirmed: false, leftovers: [resourceId] };
            const closed = await new ResourceManager({ store, provider: selected }).close({
              resourceId,
              reason: 'user_stop'
            });
            return {
              confirmed: closed.status === 'closed',
              leftovers: closed.status === 'closed' ? [] : closed.leftovers.map((x) => x.ref)
            };
          },
          pageInfo: async (id) => {
            if (!provider) throw Error('browser_provider_unavailable');
            const b = await binding(id);
            if (provider.navigationInfo) {
              const info = await provider.navigationInfo(b);
              await local.browserPages.location(id, info.url);
              return info;
            }
            const tabs = await provider.tabs(b);
            return { url: tabs[0]?.url ?? '', title: tabs[0]?.title ?? '' };
          },
          navigate: async (id, url) => {
            if (!provider) throw Error('browser_provider_unavailable');
            const next = await provider.navigate(await binding(id), url, { timeoutMs: 30000 });
            await local.browserPages.location(id, next.url);
          },
          resizeViewport: async (id, viewport) => {
            if (!provider?.resizeViewport) throw new Error('browser viewport unavailable');
            await provider.resizeViewport(await binding(id), viewport);
          },
          navigateHistory: async (id, command) => {
            if (!provider?.navigateHistory) throw new Error('browser history unavailable');
            const bound = await binding(id);
            await provider.navigateHistory(bound, command);
            if (provider.navigationInfo)
              await local.browserPages.location(id, (await provider.navigationInfo(bound)).url);
          },
          viewFacts: (id) => human.viewFacts(id, subjectId),
          observeFresh: (id) => human.observeFresh(id),
          prepareRealtime: (id, fence) => computer?.provider.prepareRealtime(id, fence) ?? null,
          desktopRunActive: async (runId) => (await runs.getRun(runId))?.status === 'running',
          desktopMode: async (id, fence, runId) => computer?.provider.desktopMode(id, fence, runId),
          observeLive: (id, modes) => human.observeLive(id, modes),
          liveFramePixels: (id, dataRef) => hub.ring(id)?.livePixels(dataRef),
          frameAvailable: (id, attachmentId) => hub.ring(id)?.hasDataRef(attachmentId) ?? false,
          openAttachment: (input) => attachments.open(input),
          currentSurfaceRevision: (id) =>
            computer?.provider.observationRevision(id) ?? human.currentTransformRevision(id),
          onFenceMoved: async (id, fence, discard) => {
            if (await isComputer(id)) await computer?.provider.clearDesktopControl(id, fence);
            else await provider?.inhibitNative(id);
            gateway.fenceMoved(id, fence);
            hub.fenceMoved(id, discard);
          }
        }
      })
  });
  registerLocalWebsocket(app, INTERACTION_VIEW_PATH, INTERACTION_VIEW_PROTOCOL);
  product.interactionView(
    {
      gateway,
      hub,
      control,
      fenceOf: async (id) => Number((await store.getResource(id))?.fence ?? -1),
      resolveSubjectId: (request) => {
        const id = request.localActor?.ownerId;
        if (!id) throw new Error('local_owner_required');
        return id;
      },
      verifyResourceUse: async (subjectId, resourceId) =>
        !('refused' in (await guard({ subjectId, resourceId })))
    },
    (mount) =>
      app.register(async (routes) => {
        mount(routes);
        routes.addHook('onRequest', async (request) => {
          if (request.headers.upgrade?.toLowerCase() !== 'websocket') return;
          const token = readSessionToken(request.headers.cookie, cookieName),
            subjectId = request.localActor?.ownerId;
          // Revoke the transport when the login session expires or is withdrawn.
          const timer = setInterval(() => {
            void (async () => {
              if (!token || !subjectId || (await resolve(token))?.owner.ownerId !== subjectId)
                request.raw.socket.destroy();
            })().catch(() => request.raw.socket.destroy());
          }, 1000);
          timer.unref();
          request.raw.socket.once('close', () => clearInterval(timer));
        });
      })
  );
}
