import type { AgentContextService } from '@keeco/agent-context';
import type { ModelClient } from '@keeco/agent-runtime';
import type { AppConfig } from '@keeco/config';
import {
  boundCatalogRouteRegistration,
  catalogInvocationResolver,
  nativeCurrentRunContext,
  type GovernedRouteRegistration,
  type RunBindingReader
} from '@keeco/execution-plane';
import type { RunLedgerPort } from '@keeco/harness';
import {
  enterpriseModelAccessAllowed,
  readResourceIdentity,
  SqlServiceAccountStore
} from '@keeco/identity';
import {
  GatewayKeyService,
  ModelCatalogService,
  ModelPublicationRevisionService,
  ProviderCredentialResolver,
  SqlGatewayApiKeyStore,
  SqlModelCatalogStore,
  SqlModelPublicationRevisionStore,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  createAssemblyModelCapacity,
  createWebModelProviderTransport
} from '@keeco/model-gateway';
import { SecretsBox } from '@keeco/secrets';
import { postgresEngine, type createPool } from '@keeco/storage';
import { CommunityModelHub } from '../../community-model-hub.js';

type Pool = ReturnType<typeof createPool>;

export interface ModelCatalogCoreDeps {
  readonly pool: Pool | null;
  readonly config: AppConfig;
}

export interface ModelCatalogCore {
  readonly secretsBox: SecretsBox | null;
  readonly catalogStore: SqlModelCatalogStore | null;
  readonly catalogCredentials: ProviderCredentialResolver | null;
  readonly enterpriseSource: (tenantId: string) => Promise<boolean>;
  readonly modelPolicy: TenantScopeModelAccessPolicy | null;
  readonly assemblyModelCapacity: ReturnType<typeof createAssemblyModelCapacity> | undefined;
  readonly modelPins: SqlModelPublicationRevisionStore | undefined;
  readonly modelPublicationRevisions: ModelPublicationRevisionService | null;
  readonly catalogGovernedClient: { current: ModelClient | null };
  readonly communityModelHub: CommunityModelHub | null;
}

/**
 * The database model catalog is the model authority. Without a configured
 * master key the catalog surface and database model resolution stay disabled;
 * there is no plaintext fallback. The caller pins model service registrations
 * on the returned store before serving.
 */
export function assembleModelCatalogCore(deps: ModelCatalogCoreDeps): ModelCatalogCore {
  const { pool, config } = deps;
  const secretsBox = config.secrets
    ? new SecretsBox({
        ...(config.secrets.masterKey !== undefined ? { masterKey: config.secrets.masterKey } : {}),
        previousMasterKeys: config.secrets.previousMasterKeys,
        allowDevFallback: config.secrets.allowDevFallback
      })
    : null;
  const catalogStore =
    pool && secretsBox
      ? new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
          preferences: { owner: 'account' }
        })
      : null;
  const catalogCredentials = secretsBox ? new ProviderCredentialResolver(secretsBox) : null;
  // Display provenance only; resource authorization is still evaluated per operation.
  const enterpriseSources = new Map<string, { expiresAt: number; value: Promise<boolean> }>();
  const enterpriseSource = (tenantId: string): Promise<boolean> => {
    const cached = enterpriseSources.get(tenantId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const value = pool
      ? pool
          .query("SELECT 1 FROM identity_tenants WHERE id=$1 AND kind='organization'", [tenantId])
          .then((result) => result.rows.length > 0)
      : Promise.resolve(false);
    if (enterpriseSources.size >= 1024) enterpriseSources.clear();
    enterpriseSources.set(tenantId, { value, expiresAt: Date.now() + 30_000 });
    void value.catch(() => enterpriseSources.delete(tenantId));
    return value;
  };
  const serviceAccounts = pool
    ? new SqlServiceAccountStore(postgresEngine(pool, { detached: true }))
    : null;
  const modelPolicy = catalogStore
    ? new TenantScopeModelAccessPolicy(
        catalogStore,
        async (principal) => {
          if (principal.serviceAccountId)
            return principal.userId === principal.serviceAccountId ? [principal] : [];
          const identity = await readResourceIdentity(pool!, {
            ...(principal.accountAuthentication
              ? { account: principal.accountAuthentication }
              : {}),
            user: { id: principal.userId, tenantId: principal.tenantId }
          });
          return (
            identity?.members.map((member) => ({
              userId: member.id,
              tenantId: member.tenant_id
            })) ?? []
          );
        },
        async (model) => model.ownerUserId === null && (await enterpriseSource(model.tenantId)),
        async (principal, model) => {
          if (principal.serviceAccountId) {
            if (model.ownerUserId !== null || principal.tenantId !== model.tenantId) return false;
            const sa = await serviceAccounts?.readPrincipal({
              tenantId: model.tenantId,
              subjectId: principal.serviceAccountId
            });
            if (
              !sa ||
              sa.status !== 'active' ||
              sa.owner.status !== 'active' ||
              !sa.modelScope.includes(model.id)
            )
              return false;
            const identity = await readResourceIdentity(pool!, {
              user: { id: sa.ownerUserId, tenantId: model.tenantId }
            });
            return !!identity?.members.some(
              (m) => m.tenant_id === model.tenantId && m.id === sa.ownerUserId
            );
          }
          return (
            model.ownerUserId !== null ||
            enterpriseModelAccessAllowed(
              pool!,
              {
                ...(principal.accountAuthentication
                  ? { account: principal.accountAuthentication }
                  : {}),
                user: { id: principal.userId, tenantId: principal.tenantId }
              },
              model.tenantId,
              model.id
            )
          );
        }
      )
    : null;
  // One advisory capacity resolver shared by the assembly port and both
  // native history bridges of this process.
  const assemblyModelCapacity =
    catalogStore && modelPolicy
      ? createAssemblyModelCapacity({ store: catalogStore, policy: modelPolicy })
      : undefined;
  const modelPins = pool
    ? new SqlModelPublicationRevisionStore(postgresEngine(pool, { detached: true }))
    : undefined;
  const modelPublicationRevisions =
    modelPins && catalogStore && modelPolicy
      ? new ModelPublicationRevisionService(catalogStore, modelPolicy, modelPins)
      : null;
  // The governed client the hot-update trigger hands to refreshed routes;
  // assigned once the model client is assembled.
  const catalogGovernedClient: { current: ModelClient | null } = { current: null };
  const communityModelHub = config.modelHub ? new CommunityModelHub(config.modelHub) : null;
  return {
    secretsBox,
    catalogStore,
    catalogCredentials,
    enterpriseSource,
    modelPolicy,
    assemblyModelCapacity,
    modelPins,
    modelPublicationRevisions,
    catalogGovernedClient,
    communityModelHub
  };
}

export interface CatalogHotSwapDeps {
  readonly tenantId: string;
  readonly catalogStore: SqlModelCatalogStore;
  readonly governedClient: { current: ModelClient | null };
  readonly capacity: ModelCatalogCore['assemblyModelCapacity'];
  readonly runStore: Parameters<typeof nativeCurrentRunContext>[0];
  /** Late-bound ports: the run ledger and binding reader assemble after the catalog. */
  readonly runLedger: () => RunLedgerPort | null;
  readonly runBindingReader: () => RunBindingReader | null;
  readonly harness: {
    updateCatalogRoutes(registration: GovernedRouteRegistration): unknown;
  };
  readonly agentContext: () => AgentContextService;
}

/**
 * Provider changes hot-swap the governed route set: new requests take the new
 * routes immediately; in-flight requests keep the registration they resolved.
 */
export function createCatalogHotSwap(deps: CatalogHotSwapDeps): () => void {
  return () => {
    void deps.catalogStore
      .listProviders(deps.tenantId, { ownerUserId: null })
      .then((providers) =>
        deps.harness.updateCatalogRoutes(
          boundCatalogRouteRegistration(
            providers,
            deps.governedClient.current!,
            // Same trusted resolver as the initial registration: a route swap
            // never widens identity to fallback principals.
            deps.runLedger() && deps.runBindingReader()
              ? catalogInvocationResolver({
                  ledger: deps.runLedger()!,
                  runs: deps.runBindingReader()!
                })
              : async () => null,
            nativeCurrentRunContext(deps.runStore, () => deps.agentContext(), deps.capacity)
          )
        )
      )
      .catch(() => {
        // A failed refresh keeps the previous route set serving;
        // the next catalog change retries.
      });
  };
}

export interface ModelCatalogServiceDeps {
  readonly core: ModelCatalogCore;
  readonly config: AppConfig;
  readonly modelProviderFetch?: typeof fetch | undefined;
  readonly runStore: Parameters<typeof nativeCurrentRunContext>[0];
  /** Late-bound ports: the run ledger and binding reader assemble after the catalog. */
  readonly runLedger: () => RunLedgerPort | null;
  readonly runBindingReader: () => RunBindingReader | null;
  readonly harness: {
    updateCatalogRoutes(registration: GovernedRouteRegistration): unknown;
  };
  readonly agentContext: () => AgentContextService;
}

export function assembleModelCatalogService(
  deps: ModelCatalogServiceDeps
): ModelCatalogService | null {
  const { core, config } = deps;
  if (!core.catalogStore || !core.catalogCredentials || !core.modelPolicy) return null;
  const catalogStore = core.catalogStore;
  const catalogCredentials = core.catalogCredentials;
  return new ModelCatalogService(
    catalogStore,
    catalogCredentials,
    new ProviderProbe({
      store: catalogStore,
      credentials: catalogCredentials,
      ...createWebModelProviderTransport(
        catalogStore,
        config.modelGateway?.privateProviders,
        deps.modelProviderFetch
      )
    }),
    core.modelPolicy,
    createCatalogHotSwap({
      tenantId: config.runtime.tenantId,
      catalogStore,
      governedClient: core.catalogGovernedClient,
      capacity: core.assemblyModelCapacity,
      runStore: deps.runStore,
      runLedger: deps.runLedger,
      runBindingReader: deps.runBindingReader,
      harness: deps.harness,
      agentContext: deps.agentContext
    })
  );
}

export interface GatewayKeysAssembly {
  readonly gatewayKeyStore: SqlGatewayApiKeyStore | null;
  readonly gatewayKeys: GatewayKeyService | null;
}

/**
 * Gateway API key lifecycle. Database-backed only: without a database these
 * routes stay unregistered. The execution-binding service-account liveness
 * port reads key facts through the same store instance.
 */
export function assembleGatewayKeys(
  deps: ModelCatalogCoreDeps & { secretsBox?: SecretsBox | null }
): GatewayKeysAssembly {
  const { pool, config } = deps;
  const gatewayKeyStore = pool
    ? new SqlGatewayApiKeyStore(postgresEngine(pool, { detached: true }))
    : null;
  const services = pool
    ? new SqlServiceAccountStore(postgresEngine(pool, { detached: true }))
    : null;
  const gatewayKeys = gatewayKeyStore
    ? new GatewayKeyService(gatewayKeyStore, {
        secrets: deps.secretsBox ?? null,
        accounts: {
          async isAccountActive(tenantId, subjectId) {
            const service = await services?.readPrincipal({ tenantId, subjectId });
            return service?.status === 'active' && service.owner.status === 'active';
          }
        },
        legacyPepper:
          config.gateway.legacyKeyPepper === undefined
            ? null
            : Buffer.from(config.gateway.legacyKeyPepper, 'utf8')
      })
    : null;
  return { gatewayKeyStore, gatewayKeys };
}
