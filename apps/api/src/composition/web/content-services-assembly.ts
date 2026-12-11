import { AsrService, PgAsrStore } from '@keeco/asr';
import type { AppConfig } from '@keeco/config';
import { PgDocumentStore, createDocumentContentStore, createDocumentPlugin } from '@keeco/document';
import { PgCoreMemoryProvider } from '@keeco/execution-plane';
import { createKnowledgeService } from '@keeco/plugins/knowledge';
import { NotificationService, PgNotificationStore } from '@keeco/plugins/notifications';
import type { createGatewayTraceSink } from '@keeco/traces';
import type { createPool } from '@keeco/storage';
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
  readonly notifications: NotificationService | null;
  readonly coreMemory: PgCoreMemoryProvider | null;
  readonly knowledge: ReturnType<typeof createKnowledgeService> | null;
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
          new PgDocumentStore(pool, createDocumentContentStore(deps.artifacts))
        )
      })
    : null;
  const documentPluginHost = documentFiber ? runtime.context.document : null;
  if (documentPluginHost) startupCleanup.borrow('document', () => documentPluginHost.close());
  const documentStore = documentPluginHost?.store ?? null;
  // Notifications: database-backed only, owner-scoped self reads.
  const notifications = pool ? new NotificationService(new PgNotificationStore(pool)) : null;
  // Core memory: the memory Cordis plugins mount after collaboration access
  // exists; the fibers are disposed on shutdown before the pool ends.
  const coreMemory = pool ? new PgCoreMemoryProvider(pool) : null;
  // Knowledge bases: the builtin module owns construction — the engine
  // assembles from configuration (unset = degraded mode; an unknown type
  // fails configuration parsing rather than silently degrading).
  const knowledge = pool ? createKnowledgeService(pool, deps.knowledge) : null;
  // ASR bridging: settings/preferences persist sealed provider credentials,
  // so the surface needs both the database and the secrets box.
  const asr =
    pool && secretsBox
      ? new AsrService(
          new PgAsrStore(pool, {
            seal: (plaintext) => secretsBox.encrypt(plaintext),
            open: (ciphertext) => secretsBox.decrypt(ciphertext)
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
