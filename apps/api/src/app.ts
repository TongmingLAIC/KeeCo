import { selectApplicationStorage } from '@keeco/config';
import { composeFoundation } from './web/foundation.js';
import { composeIdentity } from './web/identity.js';
import { composeRunLedger, composeRunRouting } from './web/run-ledger.js';
import { composeRunOrchestration } from './run-orchestration.js';
import { composeStorage } from './web/storage.js';
import { composePluginPlatform } from './web/plugin-platform.js';
import { composeCatalogs } from './web/catalogs.js';
import { composeChannelsAndDocuments } from './web/channels-documents.js';
import { composeSessionCatalog } from './web/session-catalog.js';
import { composeUsageAndModels } from './web/usage-models.js';
import { composeSkillsAndSandbox } from './web/skills-sandbox.js';
import { composeNativeTools } from './web/native-tools.js';
import { composeConnectionsAndProjects } from './web/connections-projects.js';
import { composeExecution } from './web/execution.js';
import { composeDispatch } from './web/dispatch.js';
import { composeLifecycle } from './web/lifecycle.js';
import { mountPublicRoutes } from './web/public-routes.js';
import { mountWorkspaceRoutes } from './web/workspace-routes.js';
import { mountAccountRoutes } from './web/account-routes.js';
import { mountPlatformRoutes } from './web/platform-routes.js';
import { mountInteractionServices } from './web/interaction-services.js';
import { mountInteractionRoutes } from './web/interaction-routes.js';
import { mountProductRoutes } from './web/product-routes.js';
import { mountRealtime, type RealtimeScope } from './web/realtime.js';
import { startHost, type Stage } from './host-composition.js';
import { composeManagement } from './management.js';
import { mountModelCatalog } from './model-catalog-host.js';
import { ApiStartupCleanup } from './startup-cleanup.js';
// EC-06b/R24: the SAME quota ledger the initiator reserved against, wired as
// the target-side budget verifier (structural DelegationBudgetLedgerPort).
import { type ModelClient } from '@keeco/agent-runtime';
import {
  type ChannelAdapter,
  type ChannelAdmissionLimiter,
  type ChannelIdentityResolver,
  type ConversationStarter,
  type MessagingBotLinkResolver,
  type RunLauncher
} from '@keeco/channels';
import type { AppConfig } from '@keeco/config';
import type { Context } from '@keeco/cordis';

export type OfficeHost = Context['office'];
import { IdentityService } from '@keeco/identity';
import { type ChannelHostBinder } from './channel-host.js';

// EC-06b cloud composition (P1 repair, 2026-10-18): the target-side
// delegation transport and the connection-transport family authenticate by
// their OWN presented proofs — device credentials judged by A02's authority,
// never a cookie preempting them.

export type BuildAppOptions = {
  repositoryHosting?: Partial<
    Record<
      import('@keeco/contracts').RepositoryProvider,
      import('@keeco/repository-hosting').RepositoryHostingOptions
    >
  >;
  repositoryPushTransport?: import('@keeco/plugins/project-files').RepositoryPushTransportFactory;
  repositoryCloneRunner?: import('@keeco/plugins/project-files').RepositoryCloneRunner;
  speechModelDial?: typeof import('@keeco/asr').dialAliyunDashScopeAt;
  /** Host-owned capacity policy shared by catalog Run, native, ad-hoc and consolidation calls. */
  contextBudget?: import('@keeco/model-gateway').ContextBudgetPolicy;
  uiDirectory?: string;
  /** Explicit deployment generation; the API proves its real mounted Loader before readiness. */
  publishedCompositionId?: string;
  identity?: IdentityService;
  modelClient?: ModelClient;
  /** Trusted composition port for isolated protocol fixtures or a deployment-owned egress policy. */
  modelProviderFetch?: typeof fetch;
  /** P15 batch 3 test seams: channel adapters (provider decoder/sender
   *  plugins are the batch-5 evaluation), identity/conversation/launcher
   *  ports (the P01/P12 gaps stay unwired in production), binder, bot-link. */
  channelAdapters?: ChannelAdapter[];
  channelIdentities?: ChannelIdentityResolver;
  channelConversations?: ConversationStarter;
  channelLauncher?: RunLauncher;
  channelAdmissionLimiter?: ChannelAdmissionLimiter | null;
  channelBinder?: ChannelHostBinder | null;
  channelBindingIssuer?: {
    issue(actor: { tenantId: string; userId: string }, provider: string): Promise<string>;
  } | null;
  channelBotLink?: MessagingBotLinkResolver | null;
};

/** Once routes mount, a failed stage closes the HTTP app before the startup resources. */
const MOUNT_STAGES: ReadonlySet<Stage> = new Set([
  'publicRoutes',
  'workspaceRoutes',
  'accountRoutes',
  'modelCatalog',
  'platformRoutes',
  'interactionServices',
  'interactionRoutes',
  'productRoutes',
  'realtime'
]);

export async function buildApp(config: AppConfig, options: BuildAppOptions = {}) {
  if (config.database || config.personal || config.storage) {
    if (selectApplicationStorage(config).engine !== 'postgresql')
      throw new Error('This composition requires the PostgreSQL adapter');
  }
  const startupCleanup = new ApiStartupCleanup();
  return startHost({
    seed: { config, options, startupCleanup },
    parts: {
      foundation: composeFoundation,
      identity: composeIdentity,
      runLedger: composeRunLedger,
      runOrchestration: composeRunOrchestration,
      runRouting: composeRunRouting,
      storage: composeStorage,
      pluginPlatform: composePluginPlatform,
      catalogs: composeCatalogs,
      channelsDocuments: composeChannelsAndDocuments,
      sessionCatalog: composeSessionCatalog,
      usageModels: composeUsageAndModels,
      skillsSandbox: composeSkillsAndSandbox,
      nativeTools: composeNativeTools,
      connectionsProjects: composeConnectionsAndProjects,
      execution: composeExecution,
      dispatch: composeDispatch,
      management: composeManagement,
      lifecycle: composeLifecycle,
      publicRoutes: mountPublicRoutes,
      workspaceRoutes: mountWorkspaceRoutes,
      accountRoutes: mountAccountRoutes,
      modelCatalog: mountModelCatalog,
      platformRoutes: mountPlatformRoutes,
      interactionServices: mountInteractionServices,
      interactionRoutes: mountInteractionRoutes,
      productRoutes: mountProductRoutes,
      realtime: mountRealtime
    },
    result: (d: RealtimeScope) => ({
      app: d.app,
      monitor: d.monitor,
      runtime: d.runtime,
      runStore: d.runStore,
      mcpInputDecisions: d.mcpInputDecisions
    }),
    failed: async (d, stage, cause) => {
      let reason = cause;
      if (MOUNT_STAGES.has(stage))
        try {
          await d.app.close();
        } catch (error) {
          reason = error;
        }
      return startupCleanup.abort(reason);
    }
  });
}
