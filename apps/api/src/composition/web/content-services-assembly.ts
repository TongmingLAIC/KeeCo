import { memoryContextProvider } from './agent-context-assembly.js';
import { AsrService, SqlAsrStore, asrAccountDirectory } from '@keeco/asr';
import type { AppConfig } from '@keeco/config';
import {
  SqlDocumentStore,
  createDocumentContentStore,
  createDocumentPlugin
} from '@keeco/document';
import { PgCoreMemoryProvider } from '@keeco/execution-plane';
import { knowledgeProvider } from '@keeco/plugins/composition/knowledge-provider';
import { openNotificationDelivery } from '@keeco/plugins/composition';
import type { createGatewayTraceSink } from '@keeco/traces';
import { postgresEngine, type createPool } from '@keeco/storage';
import { EnterpriseSpeechBinding } from '../../enterprise-speech-binding.js';
import type { PlatformRuntime } from '../../runtime.js';
import { CatalogSpeechModels } from '../../speech-models.js';
import type { ApiStartupCleanup } from '../../startup-cleanup.js';
import type { ModelCatalogCore } from './model-catalog-assembly.js';

type Pool = ReturnType<typeof createPool>;

export interface ContentServicesAssemblyDeps {
  readonly pool: Pool | null;
  readonly runtime: PlatformRuntime;
  readonly startupCleanup: ApiStartupCleanup;
  readonly artifacts: AppConfig['artifacts'];
  readonly knowledge: AppConfig['knowledge'];
  readonly secretsBox: ModelCatalogCore['secretsBox'];
  readonly catalogStore: ModelCatalogCore['catalogStore'];
  readonly catalogCredentials: ModelCatalogCore['catalogCredentials'];
  readonly modelPolicy: ModelCatalogCore['modelPolicy'];
  readonly speechModelDial?: typeof import('@keeco/asr').dialAliyunDashScopeAt;
  readonly traceSink: ReturnType<typeof createGatewayTraceSink> | null;
  /** Late-bound: the budget host is declared with the metering plane further below. */
  readonly quotaGuard: () => PlatformRuntime['context']['budget']['quota'];
  readonly usageMeter: () => PlatformRuntime['context']['budget']['meter'];
}

export interface ContentServicesAssembly {
  readonly documentFiber: Awaited<ReturnType<PlatformRuntime['composition']['mount']>> | null;
  readonly documentPluginHost: PlatformRuntime['context']['document'] | null;
  readonly documentStore: NonNullable<PlatformRuntime['context']['document']>['store'] | null;
  readonly notifications: ReturnType<typeof openNotificationDelivery>;
  readonly coreMemory: PgCoreMemoryProvider | null;
  readonly knowledge:
    import('@keeco/plugins/composition/knowledge-provider').KnowledgeSource | null;
  readonly asr: AsrService | null;
  readonly enterpriseSpeechBinding: EnterpriseSpeechBinding | undefined;
  readonly speechModels: CatalogSpeechModels | undefined;
}

/**
 * Content services plane: document authority (P14 batch 2), notifications
 * (P15 batch 1), core memory (P16), knowledge bases (P16 batches 3+4) and
 * ASR/speech bridging (P15 batch 4). Every surface is database-backed and
 * fail-closed: without a pool the routes stay unmounted (honest 404, never
 * faked); sealed speech credentials additionally require the secrets box.
 */
export async function assembleContentServices(
  deps: ContentServicesAssemblyDeps
): Promise<ContentServicesAssembly> {
  const { pool, runtime, startupCleanup, secretsBox, catalogStore, catalogCredentials } = deps;
  const { modelPolicy, traceSink } = deps;
  // Document authority: the Host callback surface mounts only with the
  // database (revision/proposal/receipt store), a configured host token key,
  // and the artifact plane carrying attachment bytes — the legacy constructor
  // refused to build the handler without all three.
  const documentFiber = pool
    ? await runtime.composition.mount({
        name: '@keeco/document',
        plugin: createDocumentPlugin(
          new SqlDocumentStore(postgresEngine(pool), createDocumentContentStore(deps.artifacts))
        )
      })
    : null;
  const documentPluginHost = documentFiber ? runtime.context.document : null;
  if (documentPluginHost) startupCleanup.borrow('document', () => documentPluginHost.close());
  const documentStore = documentPluginHost?.store ?? null;
  // Notifications: database-backed only, owner-scoped self reads.
  const notifications = pool ? openNotificationDelivery(postgresEngine(pool)) : null;
  // Core memory: the memory Cordis plugins mount after collaboration access
  // exists; the fibers are disposed on shutdown before the pool ends.
  const coreMemory = pool && memoryContextProvider() ? new PgCoreMemoryProvider(pool) : null;
  // Knowledge bases: the builtin module owns construction — the engine
  // assembles from configuration (unset = degraded mode; an unknown type
  // fails configuration parsing rather than silently degrading).
  const knowledge = pool
    ? (knowledgeProvider?.open(postgresEngine(pool, { detached: true }), deps.knowledge) ?? null)
    : null;
  // ASR bridging: settings/preferences persist sealed provider credentials,
  // so the surface needs both the database and the secrets box.
  const asr =
    pool && secretsBox
      ? new AsrService(
          new SqlAsrStore({
            engine: postgresEngine(pool, { detached: true }),
            directory: asrAccountDirectory(postgresEngine(pool, { detached: true })),
            cipher: {
              seal: async (plaintext, aad) => secretsBox.encrypt(plaintext, aad),
              unseal: async (ciphertext, aad) => secretsBox.decrypt(ciphertext, aad)
            },
            openLegacyField: (ciphertext) => secretsBox.decrypt(ciphertext)
          })
        )
      : null;
  const enterpriseSpeechBinding =
    pool && catalogStore ? new EnterpriseSpeechBinding(pool, catalogStore) : undefined;
  const speechModels =
    catalogStore && modelPolicy && catalogCredentials
      ? new CatalogSpeechModels({
          ...(enterpriseSpeechBinding ? { enterpriseBinding: enterpriseSpeechBinding } : {}),
          ...(deps.speechModelDial ? { dial: deps.speechModelDial } : {}),
          store: catalogStore,
          policy: modelPolicy,
          credentials: catalogCredentials,
          quotaGuard: { enforceRequest: (input) => deps.quotaGuard().enforceRequest(input) },
          get usageMeter() {
            return deps.usageMeter();
          },
          ...(traceSink ? { traceSink } : {})
        })
      : undefined;
  return {
    documentFiber,
    documentPluginHost,
    documentStore,
    notifications,
    coreMemory,
    knowledge,
    asr,
    enterpriseSpeechBinding,
    speechModels
  };
}
