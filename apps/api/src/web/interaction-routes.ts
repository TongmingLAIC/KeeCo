import { resourceOperation } from '@keeco/plugins/composition/resource-policy';
import { CapabilityPermissions } from '@keeco/execution-plane';
import { ResourceManager, activationBinding } from '@keeco/interaction-runtime';
import { ClientPortService } from '@keeco/interaction-view';
import {
  browserNativeToolSpecs,
  canResumeInteractionRun,
  createBrowserToolInvoker,
  createLedgerPreRunFacts,
  createSessionResourceRehydrator
} from '../interaction-compose.js';
import { registerInteractionComputerUseStatusRoute } from '../interaction-computer-use.js';
import { withTakeoverNotification } from '../interaction-notify.js';
import { registerInteractionOpsRoutes } from '../interaction-ops.js';
import { defineNativeToolDefinitions } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import type { InteractionServicesScope } from './interaction-services.js';

/** @internal */
export async function mountInteractionRoutes(d: InteractionServicesScope) {
  const {
    app,
    browserUseConfig,
    browserUsePlugin,
    computerSettings,
    computerUseDriverFailure,
    computerUsePlugin,
    config,
    hasTenantPermission,
    humanLauncher,
    interactionAccountDirectory,
    interactionActiveResources,
    interactionAttachments,
    interactionControl,
    interactionGateway,
    interactionHub,
    interactionHuman,
    interactionLeases,
    interactionNotifier,
    interactionOpsHealth,
    interactionPermissionBoundary,
    interactionStore,
    monitor,
    pool,
    readComputerSetting,
    readComputerSwitch,
    resourceUseGuard,
    runStore,
    runtime
  } = d;
  d.product.interaction({
    ...(humanLauncher ? { launch: humanLauncher } : {}),
    ...(computerUsePlugin ? { apps: () => computerUsePlugin.provider.applications() } : {}),
    portFor: (accountId) =>
      new ClientPortService({
        store: interactionStore,
        leases: interactionLeases,
        gateway: interactionGateway,
        control: interactionControl,
        subjectId: accountId,
        context: {
          canResumeRun: async (runId) =>
            !!interactionAccountDirectory &&
            canResumeInteractionRun(
              runStore,
              interactionAccountDirectory,
              runId,
              accountId,
              interactionActiveResources
            ),
          closeResource: async (resourceId) => {
            const resource = await interactionStore.getResource(resourceId);
            if (resource?.status === 'closed') return { confirmed: true, leftovers: [] };
            const provider =
              resource?.kind === 'computer'
                ? computerUsePlugin?.provider
                : browserUsePlugin?.provider;
            if (!provider) return { confirmed: false, leftovers: [resourceId] };
            const closed = await new ResourceManager({ store: interactionStore, provider }).close({
              resourceId,
              reason: 'user_stop'
            });
            return {
              confirmed: closed.status === 'closed',
              leftovers: closed.status === 'closed' ? [] : closed.leftovers.map((row) => row.ref)
            };
          },
          ...(browserUsePlugin
            ? {
                pageInfo: async (resourceId: string) => {
                  const resource = await interactionStore.getResource(resourceId),
                    activation = await interactionStore.currentActivation(resourceId);
                  if (!resource || !activation) throw new Error('browser activation unavailable');
                  if (browserUsePlugin.provider.navigationInfo)
                    return browserUsePlugin.provider.navigationInfo(
                      activationBinding(resource, activation)
                    );
                  const pages = await browserUsePlugin.provider.tabs(
                    activationBinding(resource, activation)
                  );
                  return { url: pages[0]?.url ?? '', title: pages[0]?.title ?? '' };
                },
                resizeViewport: async (
                  resourceId: string,
                  viewport: import('@keeco/interaction-contracts').BrowserViewport
                ) => {
                  const resource = await interactionStore.getResource(resourceId),
                    activation = await interactionStore.currentActivation(resourceId);
                  if (!resource || !activation || !browserUsePlugin.provider.resizeViewport)
                    throw new Error('browser viewport unavailable');
                  await browserUsePlugin.provider.resizeViewport(
                    activationBinding(resource, activation),
                    viewport
                  );
                },
                navigateHistory: async (
                  resourceId: string,
                  command: 'back' | 'forward' | 'reload'
                ) => {
                  const resource = await interactionStore.getResource(resourceId),
                    activation = await interactionStore.currentActivation(resourceId);
                  if (!resource || !activation || !browserUsePlugin.provider.navigateHistory)
                    throw new Error('browser history unavailable');
                  await browserUsePlugin.provider.navigateHistory(
                    activationBinding(resource, activation),
                    command
                  );
                },
                navigate: async (resourceId: string, url: string) => {
                  const resource = await interactionStore.getResource(resourceId);
                  const activation = await interactionStore.currentActivation(resourceId);
                  if (!resource || !activation) throw new Error('browser activation unavailable');
                  await browserUsePlugin.provider.navigate(
                    activationBinding(resource, activation),
                    url,
                    { timeoutMs: 30_000 }
                  );
                }
              }
            : {}),
          // AGENTS.md 企业策略 (use boundary before takeover): a resource
          // sealed to an enterprise attach endpoint re-verifies the exact
          // registry row + live membership before controller control is
          // granted — revocation must not become human-drivable either.
          // resume/stop stay open by design (handback + the owner's kill
          // switch must keep working so a revoked resource closes cleanly).
          ...(interactionHuman
            ? {
                authorizeResourceUse: (input: { subjectId: string; resourceId: string }) =>
                  resourceUseGuard(input)
              }
            : {}),
          // Live driver facts when composed; provider-less negotiation
          // answers unavailable with the precise reason (A28).
          ...(interactionHuman
            ? {
                viewFacts: (resourceId: string) =>
                  interactionHuman.viewFacts(resourceId, accountId),
                observeFresh: (resourceId: string) => interactionHuman.observeFresh(resourceId),
                // Full observation for the owner-facing picker surface; the
                // frame-bytes face rides the same owner-scoped attachment
                // port the driver writes captures through.
                observeLive: (resourceId: string, modes: readonly ('dom' | 'image')[]) =>
                  interactionHuman.observeLive(resourceId, modes),
                ...(interactionAttachments
                  ? {
                      liveFramePixels: (resourceId: string, dataRef: string) =>
                        interactionHub.ring(resourceId)?.livePixels(dataRef),
                      frameAvailable: (resourceId: string, attachmentId: string) =>
                        interactionHub.ring(resourceId)?.hasDataRef(attachmentId) ?? false,
                      openAttachment: (input: { attachmentId: string; asSubjectId: string }) =>
                        interactionAttachments.open(input)
                    }
                  : {}),
                // WP09 §12.3 目标标注: the live surface revision proves mark
                // freshness (page changed → prompt re-selection).
                currentSurfaceRevision: (resourceId: string) =>
                  computerUsePlugin?.provider.observationRevision(resourceId) ??
                  interactionHuman.currentTransformRevision(resourceId)
              }
            : {
                viewFacts: async () => ({
                  viewTransports: [],
                  available: false,
                  availabilityReason: 'no interaction provider composed in this profile',
                  grantedPresentation: new Set<string>(),
                  fence: 0
                })
              }),
          // A fence move (takeover/handback/stop) kills watch tickets and
          // live view lanes proactively (§13.4): dead authority disconnects,
          // it does not pixel-drift.
          onFenceMoved: (resourceId, fence, discardFrames) => {
            interactionGateway.fenceMoved(resourceId, fence);
            interactionHub.fenceMoved(resourceId, discardFrames);
          }
        }
      }),
    protocolVersion: { major: 1, minor: 0 }
  });
  // WP12 step 5 运维面: tenant operator status (resource/operation counts,
  // 权限归属 live list, capacity truth, retained sweep facts, recent
  // interaction events). Registered only with a browserUse section — that
  // section owns the node, capacity and sweep the face reports on. The
  // directory decides `sandbox.read`; data is tenant-scoped by the caller.
  if (browserUseConfig) {
    registerInteractionOpsRoutes(app, {
      store: interactionStore,
      health: interactionOpsHealth,
      node: {
        nodeId: browserUseConfig.nodeId,
        maxLive: browserUseConfig.maxLiveResourcesPerNode
      },
      authorize: (user) => hasTenantPermission(user, 'sandbox.read'),
      events: () => monitor.snapshot().events
    });
  }
  // Computer-use guidance face (slice ①): registered UNCONDITIONALLY so an
  // unconfigured or driver-failed deployment still answers honestly instead
  // of 404 — the page guides the operator to the YAML section / TCC grant.
  // The plugin is the LIVE probe source; composition blockers mirror the
  // plugin gate above (driver pin + attachment/account-directory planes).
  registerInteractionComputerUseStatusRoute(app, {
    computerUse: config.computerUse,
    driverFailure: computerUseDriverFailure,
    plugin: computerUsePlugin?.provider ?? null,
    composeBlockers: [
      ...(computerUseDriverFailure ? [`驱动校验失败：${computerUseDriverFailure}`] : []),
      ...(!interactionAttachments ? ['附件平面缺失（artifacts）'] : []),
      ...(!interactionAccountDirectory ? ['账号目录平面缺失（identity）'] : [])
    ],
    authorize: (user) => hasTenantPermission(user, 'sandbox.read'),
    keecoAuthorization: readComputerSwitch,
    ...(computerSettings
      ? {
          setting: {
            read: async (accountId: string) => {
              const current = await readComputerSetting(accountId);
              return { enabled: current.enabled, revision: current.settingsRevision };
            },
            set: async (accountId: string, enabled: boolean, revision: number) => {
              const owner = await interactionAccountDirectory?.ownerContextOfSubject(accountId);
              if (!owner) throw new Error('computer_owner_unavailable');
              return computerSettings.setResourceAccess(
                owner.userId,
                resourceOperation('openComputer'),
                enabled,
                revision
              );
            }
          }
        }
      : {})
  });
  // browser.* on the harness ToolRuntime — same ledger binding as every
  // other native tool (session mapping → RunRecord → revalidation); the
  // shared active-resource pointer routes resourceId-less tool calls (§8)
  // on BOTH dispatch paths (harness bridge + ledger target below).
  if (browserUsePlugin && interactionAccountDirectory) {
    d.browserLedgerInvoke = createBrowserToolInvoker({
      permissions: new CapabilityPermissions(pool!, runtime.harness.capabilityCatalog.list),
      invoke: browserUsePlugin.invoke,
      activeResources: interactionActiveResources,
      directory: interactionAccountDirectory,
      // WP09 文件接收: delivered files persist as owner-scoped delivery
      // rows keyed by the dispatch call id — receiveFiles lists them for
      // form-independent clients without riding the session transcript.
      recordDeliveries: async ({ callId, resourceId, ownerSubjectId, files }) => {
        const now = new Date();
        for (const file of files) {
          await interactionStore.recordDelivery({
            deliveryId: newEntityId(),
            callId,
            resourceId,
            ownerSubjectId,
            attachmentId: file.attachmentId,
            filename: file.filename,
            byteSize: file.byteSize,
            now
          });
        }
      },
      // Browser Use ④-2: the explicit session ↔ resource association. The
      // in-process routing pointer (keyed by session) already exists — this
      // makes the link durable and queryable per session, so the session
      // pane lists ITS browsers instead of every owner resource, and a page
      // refresh or API restart does not lose the relationship.
      recordSessionResource: async ({ sessionId, resourceId, ownerSubjectId }) => {
        await interactionStore.associateSessionResource({
          sessionId,
          resourceId,
          ownerSubjectId,
          now: new Date()
        });
      },
      // The read side of the same association (run-11): after an API
      // restart the routing pointer is gone but the session's browser is
      // still open — a resourceId-less tool call rehydrates from the
      // newest live association instead of stranding the task.
      rehydrateResource: createSessionResourceRehydrator({
        store: interactionStore,
        kind: 'browser'
      }),
      // WP13 step 2 (A24) 运行前校验: node liveness, run authority (a dead
      // login maps to a takeover request, never silent continuation), budget
      // and deadline headroom — checked at browser.open before any resource
      // exists, over the same ledger faces the authority source reads.
      // A takeover-grade refusal additionally notifies the task owner once
      // per run (step 5) — the synchronous refusal stays the outcome.
      ...(browserUseConfig
        ? {
            preRun: {
              facts: (() => {
                const facts = createLedgerPreRunFacts({
                  runStore,
                  directory: interactionAccountDirectory,
                  localNodeId: browserUseConfig.nodeId,
                  providerOnline: () => browserUsePlugin !== null
                });
                return interactionNotifier
                  ? withTakeoverNotification(facts, interactionNotifier)
                  : facts;
              })(),
              nodeId: browserUseConfig.nodeId
            }
          }
        : {})
    });
    d.browserLedgerInvoke = interactionPermissionBoundary!.invoker(d.browserLedgerInvoke);
    browserUsePlugin.registerTools(() =>
      runtime.harness.registerCapabilityTools(
        defineNativeToolDefinitions({
          specs: browserNativeToolSpecs(),
          invoke: d.browserLedgerInvoke!,
          runFor: d.nativeRunResolver
        })
      )
    );
  }
  return {};
}

/** @internal */
export type InteractionRoutesScope = InteractionServicesScope &
  Awaited<ReturnType<typeof mountInteractionRoutes>>;
