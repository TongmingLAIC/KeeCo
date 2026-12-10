import { registerLocalWebsocket } from './local-websocket.js';
import type { FastifyInstance } from 'fastify';
import type { LocalOwnerSession } from '@keeco/identity';
import type { RunStore } from '@keeco/agent-runtime';
import { canResumeInteractionRun } from './interaction-compose.js';
import { BrowserHumanPort, BrowserFrameSource } from '@keeco/plugins/browser';
import { LeaseManager, ResourceManager, activationBinding } from '@keeco/interaction-runtime';
import { ClientPortService, ViewGateway, FrameHub, ControlChannel } from '@keeco/interaction-view';
import type { mountLocalBuiltinTools } from './local-builtin-tools.js';
import { type InteractionRouteOptions } from './interaction-routes.js';
import { INTERACTION_VIEW_PATH, INTERACTION_VIEW_PROTOCOL } from './interaction-ws.js';
import { ClientPortError } from '@keeco/interaction-view';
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
  const { interactionStore: store, browser, attachments } = local,
    provider = browser.provider;
  const gateway = new ViewGateway(),
    hub = new FrameHub(),
    leases = new LeaseManager({ store });
  const guard = (input: { subjectId: string; resourceId: string }) =>
    browser.service.resourceUseGuard(input);
  const human = new BrowserHumanPort({ store, provider, useGuard: guard });
  const control = new ControlChannel(store, human, human);
  const frames = new BrowserFrameSource(
    {
      store,
      provider,
      attachments,
      useGuard: guard,
      guardRecheckIntervalMs: 1000,
      viewerDemand: hub
    },
    hub
  );
  const binding = async (id: string) => {
    const r = await store.getResource(id),
      a = await store.currentActivation(id);
    if (!r || !a) throw new Error('browser activation unavailable');
    return activationBinding(r, a);
  };
  frames.start();
  app.addHook('preClose', async () => {
    await frames.stop();
  });
  const launch = createHumanInteractionLauncher({
    ...(assertSession ? { assertSession } : {}),
    store,
    recordBrowserPage: (resourceId, url) => local.browserPages.record(resourceId, null, url),
    directory: local.directory,
    workspaceId,
    browser: { provider, nodeId: local.nodeId, maxLive: local.maxLive },
    computer: null
  });
  product.interaction({
    protocolVersion: { major: 1, minor: 0 },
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
      await store.associateSessionResource({
        sessionId,
        resourceId,
        ownerSubjectId: principal.ownerId,
        now: new Date()
      });
    },
    launch: async (principal, request) => {
      if (request.kind !== 'browser' || !request.replacesResourceId)
        return launch(principal, request);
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
            canResumeInteractionRun(runs, local.directory, runId, subjectId, local.activeBrowsers),
          authorizeResourceUse: guard,
          nativePresentation: async (id, interactive, expiresAt) =>
            provider.nativePresentation(await binding(id), interactive, expiresAt),
          browserPage: local.browserPages.presentation,
          closeResource: async (resourceId) => {
            const closed = await new ResourceManager({ store, provider }).close({
              resourceId,
              reason: 'user_stop'
            });
            return {
              confirmed: closed.status === 'closed',
              leftovers: closed.status === 'closed' ? [] : closed.leftovers.map((x) => x.ref)
            };
          },
          pageInfo: async (id) => {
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
            const next = await provider.navigate(await binding(id), url, { timeoutMs: 30000 });
            await local.browserPages.location(id, next.url);
          },
          resizeViewport: async (id, viewport) => {
            if (!provider.resizeViewport) throw new Error('browser viewport unavailable');
            await provider.resizeViewport(await binding(id), viewport);
          },
          navigateHistory: async (id, command) => {
            if (!provider.navigateHistory) throw new Error('browser history unavailable');
            const bound = await binding(id);
            await provider.navigateHistory(bound, command);
            if (provider.navigationInfo)
              await local.browserPages.location(id, (await provider.navigationInfo(bound)).url);
          },
          viewFacts: (id) => human.viewFacts(id, subjectId),
          observeFresh: (id) => human.observeFresh(id),
          observeLive: (id, modes) => human.observeLive(id, modes),
          liveFramePixels: (id, dataRef) => hub.ring(id)?.livePixels(dataRef),
          frameAvailable: (id, attachmentId) => hub.ring(id)?.hasDataRef(attachmentId) ?? false,
          openAttachment: (input) => attachments.open(input),
          currentSurfaceRevision: (id) => human.currentTransformRevision(id),
          onFenceMoved: async (id, fence, discard) => {
            await provider.inhibitNative(id);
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
