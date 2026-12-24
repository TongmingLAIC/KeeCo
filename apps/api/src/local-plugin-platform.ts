import type { ArtifactReferenceRetainer, ArtifactService } from '@keeco/artifacts';
import { PackageStore, type RuntimeHostPeer } from '@keeco/harness';
import {
  BundleHostOwner,
  sqlitePluginArtifactRetainer,
  openSqliteStandardPluginStore,
  StandardPluginService,
  trustedServiceArtifactRetainer,
  TrustedServiceOwner,
  type BundleHost,
  type StandardActor,
  type StandardAuthority,
  type TrustedServicePin
} from '@keeco/plugin-platform';
import type { Composition } from '@keeco/plugins/composition';
import { linkeeMemOffer } from '@keeco/plugins/memory/host/offer';
import { shippedSkillOffers } from '@keeco/plugins/composition/skill-offers';
import type { SqliteDatabase } from '@keeco/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { KeyObject } from 'node:crypto';
import { join } from 'node:path';
import {
  HostBundleOwner,
  runtimeHostFamily,
  selectBundleOwner,
  type HostBundle
} from './builtin-bundles.js';
import { nativeHostServices } from './cordis-native-services.js';
import { declaredBundleAccess, type BundleAccessHost } from './declared-bundle-access.js';
import { localPluginOwner } from './local-plugin-owner.js';
import { PluginClientAssets } from './plugin-client-assets.js';
import { mountLocalPluginDirectory } from './local-plugin-directory.js';
import type { LocalActor } from './app-core.js';
import { type StandardPluginRoutesOptions } from './standard-plugin-import.js';
import type { ProductDomains } from './shared-domains.js';

/** Explicit composition root. First-party keys and verified accounts come from the host, never package inputs.
 * Can be mounted in an isolated personal-local host without changing Harness or daily user data. */
export async function openLocalPluginHost(options: {
  product: Pick<ProductDomains, 'pluginMarket' | 'standardPlugins'>;
  workspaceId?: string;
  app: FastifyInstance;
  runtimeControls?: NonNullable<StandardPluginRoutesOptions['runtimeControls']>;
  cordisInventory?: NonNullable<StandardPluginRoutesOptions['cordisInventory']>;
  community?: import('./community-plugin-catalog.js').ResolveCommunity;
  mcpRegistry?: StandardPluginRoutesOptions['mcpRegistry'];
  memoryServer?: NonNullable<StandardPluginRoutesOptions['memoryServer']>;
  managedOffers?: StandardPluginRoutesOptions['builtins'];
  sharedMcpPackages?: readonly string[];
  connectedMcp?: NonNullable<StandardPluginRoutesOptions['connectedMcp']>;
  skillOrigins?: NonNullable<StandardPluginRoutesOptions['skillOrigins']>;
  database: SqliteDatabase;
  directory?: { root: string; owner(): Promise<LocalActor | null> };
  artifacts(references: ArtifactReferenceRetainer): ArtifactService;
  authority:
    | StandardAuthority
    | ((store: Awaited<ReturnType<typeof openSqliteStandardPluginStore>>) => StandardAuthority);
  resolveActor(request: FastifyRequest): Promise<StandardActor | null>;
  publisher(key: string): KeyObject | null;
  authorizeRun(actor: StandardActor, runId: string): Promise<boolean>;
  sealedContext?: ConstructorParameters<typeof TrustedServiceOwner>[1]['sealedContext'];
  ports(pin: TrustedServicePin): Record<string, unknown>;
  owners?: ConstructorParameters<typeof StandardPluginService>[1]['owners'];
  browsableMemoryLibraries?: NonNullable<StandardPluginRoutesOptions['browsableMemoryLibraries']>;
  customMcpPrograms?(): readonly string[];
  prepareLocalBundle?(actor: StandardActor, packageKey: string): Promise<void>;
  onBuiltinInstalled?: StandardPluginRoutesOptions['onBuiltinInstalled'];
  onService?(service: StandardPluginService): void;
  feishuCalendarSource?(actor: StandardActor): Promise<string | undefined>;
  hostBundles?: {
    bundles: readonly HostBundle[];
    composition: Composition;
    platform: string;
    offerProbe?(domain: string): (() => Promise<boolean>) | undefined;
  };
  native?: {
    access?: Pick<
      BundleAccessHost,
      'connections' | 'principalOf' | 'withArtifactRead' | 'resourceResolver'
    >;
    services?: NonNullable<ConstructorParameters<typeof BundleHostOwner>[0]['services']>;
    host: BundleHost;
    root: string;
    hostPeers: readonly RuntimeHostPeer[];
    modelClient?(): import('@keeco/agent-runtime').ModelClient | null;
    registerCapability?(
      request: import('@keeco/execution-plane').HarnessMountRequest,
      tenantId: string
    ): () => void;
  };
}) {
  const store = await openSqliteStandardPluginStore(options.database, (tenantId) =>
    localPluginOwner(options.database, tenantId)
  );
  const owner = await TrustedServiceOwner.open(options.database, {
    publisher: options.publisher,
    authorizeRun: options.authorizeRun,
    ...(options.sealedContext ? { sealedContext: options.sealedContext } : {}),
    ports: options.ports,
    service: () => service,
    read: async (context, id) => {
      const { stream } = await artifacts.open(context.actor.tenantId, id);
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of stream) {
        total += chunk.byteLength;
        if (total > 2 * 1024 * 1024) throw new Error('trusted_service_code_limit');
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    }
  });
  const trustedReferences = trustedServiceArtifactRetainer(options.database);
  const pluginReferences = sqlitePluginArtifactRetainer(options.database);
  const artifacts = options.artifacts({
    retained: async (fact) =>
      (await pluginReferences.retained(fact)) || (await trustedReferences.retained(fact))
  });
  const clientAssets: PluginClientAssets = new PluginClientAssets({
    artifacts,
    service: (): StandardPluginService => service,
    approved: (context) => service.codeApproved(context)
  });
  const bundleHost: BundleHostOwner | undefined = options.native
    ? new BundleHostOwner({
        host: options.native.host,
        store: new PackageStore(join(options.native.root, 'packages')),
        runtimeRoot: join(options.native.root, 'runtime'),
        hostPeers: options.native.hostPeers,
        // Installed Bundles declare the runtime family, not the operating system.
        ...(options.hostBundles
          ? { hostRole: runtimeHostFamily(options.hostBundles.platform) }
          : {}),
        services: async (context, request, browserReads, files, browserKind) => [
          ...nativeHostServices(
            request,
            context.actor.tenantId,
            () => options.native?.modelClient?.() ?? null,
            options.native?.registerCapability
              ? () => options.native!.registerCapability!(request, context.actor.tenantId)
              : undefined,
            options.native?.access
              ? declaredBundleAccess(context, {
                  ...options.native.access,
                  artifacts,
                  platform: () => service,
                  isShipped: (key, digest) =>
                    !!options.hostBundles?.bundles.some(
                      (b) => b.supply.packageKey === key && b.supply.digest === digest
                    )
                })
              : undefined
          ),
          ...((await options.native?.services?.(
            context,
            request,
            browserReads,
            files,
            browserKind
          )) ?? [])
        ],
        service: (): StandardPluginService => service,
        read: async (context, id) => {
          const { stream } = await artifacts.open(context.actor.tenantId, id);
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of stream) {
            size += chunk.byteLength;
            if (size > 8 * 1024 * 1024) throw new Error('Native package asset exceeds limit');
            chunks.push(Buffer.from(chunk));
          }
          return Buffer.concat(chunks);
        }
      })
    : undefined;
  const hostBundles = options.hostBundles
    ? new HostBundleOwner({ ...options.hostBundles, service: () => service })
    : undefined;
  const service: StandardPluginService = new StandardPluginService(store, {
    artifacts,
    deleteLocalFiles: async (tenantId, revisions, artifactIds) => {
      await bundleHost?.deleteLocalPackageFiles(revisions);
      for (const id of artifactIds) await artifacts.remove(tenantId, id);
    },
    authority:
      typeof options.authority === 'function' ? options.authority(store) : options.authority,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    owners: {
      ...options.owners,
      'trusted-service': owner,
      'client-module': clientAssets,
      ...(bundleHost
        ? { 'bundle-host': hostBundles ? selectBundleOwner(hostBundles, bundleHost) : bundleHost }
        : hostBundles
          ? { 'bundle-host': hostBundles }
          : {})
    }
  });
  options.onService?.(service);
  const localFiles = options.directory
    ? await mountLocalPluginDirectory({
        app: options.app,
        db: options.database,
        root: options.directory.root,
        owner: options.directory.owner,
        service,
        artifacts,
        shipped: new Set(options.hostBundles?.bundles.map((bundle) => bundle.supply.packageKey))
      })
    : undefined;
  clientAssets.register(options.app, options.resolveActor);
  const feishu = options.hostBundles?.bundles.find(
    (bundle) => bundle.supply.packageKey === '@keeco/plugins/feishu'
  );
  options.product.standardPlugins({
    ...(localFiles ? { localFiles } : {}),
    platformEntries: () => options.hostBundles?.composition.snapshot() ?? [],
    ...(options.runtimeControls ? { runtimeControls: options.runtimeControls } : {}),
    ...(options.native?.access ? { connections: options.native.access.connections } : {}),
    documents: artifacts,
    ...(options.cordisInventory ? { cordisInventory: options.cordisInventory } : {}),
    ...(options.memoryServer ? { memoryServer: options.memoryServer } : {}),
    ...(options.mcpRegistry ? { mcpRegistry: options.mcpRegistry } : {}),
    sharedMcpPackages: options.sharedMcpPackages,
    ...(options.connectedMcp ? { connectedMcp: options.connectedMcp } : {}),
    ...(options.skillOrigins ? { skillOrigins: options.skillOrigins } : {}),
    ...(options.browsableMemoryLibraries
      ? { browsableMemoryLibraries: options.browsableMemoryLibraries }
      : {}),
    ...(options.customMcpPrograms ? { customMcpPrograms: options.customMcpPrograms } : {}),
    hostBundles: options.hostBundles?.bundles,
    syncShippedRevisions: true,
    ...(options.onBuiltinInstalled ? { onBuiltinInstalled: options.onBuiltinInstalled } : {}),
    builtins: [
      linkeeMemOffer,
      ...shippedSkillOffers,
      ...(options.managedOffers ?? []),
      ...(options.hostBundles?.bundles ?? [])
        .filter((bundle) => bundle !== feishu)
        .map((bundle) => {
          const key = bundle.supply.packageKey.slice('@keeco/plugins/'.length);
          const available = options.hostBundles?.offerProbe?.(key);
          return {
            key,
            bundle,
            ...(available ? { available } : {}),
            scope: async () => 'user' as const
          };
        }),
      ...(feishu
        ? [
            {
              key: 'feishu',
              bundle: feishu,
              scope: async () => 'user' as const,
              presentation: async (actor: StandardActor) => {
                const calendarSource = await options.feishuCalendarSource?.(actor);
                return { localAccounts: true, ...(calendarSource ? { calendarSource } : {}) };
              }
            }
          ]
        : [])
    ],
    service,
    resolveActor: options.resolveActor
  });
  options.product.pluginMarket({
    community: options.community,
    hostBundles: options.hostBundles?.bundles,
    service,
    resolveActor: options.resolveActor,
    hostPeers: options.native?.hostPeers ?? []
  });
  const sweep = async () => {
    // The partial index on open runs is empty on an idle host. Only a live
    // service run needs the optional agent ledger and its terminal-state join.
    const pending = await options.database.query(
      `SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_runs') AS has_ledger
       FROM trusted_service_runs WHERE closed=0 LIMIT 1`
    );
    if (pending.rows[0]?.['has_ledger']) {
      const rows = (
        await options.database.query(
          "SELECT s.run_id,s.pin FROM trusted_service_runs s LEFT JOIN agent_runs r ON r.id=s.run_id WHERE s.closed=0 AND (r.id IS NULL OR r.status IN ('succeeded','failed','canceled')) LIMIT 100"
        )
      ).rows;
      for (const row of rows) {
        const pin = JSON.parse(String(row.pin)) as TrustedServicePin;
        await owner.finish(pin.actor, String(row.run_id));
      }
    }
    await service.reconcileTransitions();
  };
  await sweep();
  let sweeping: Promise<void> | undefined;
  const timer = setInterval(() => {
    sweeping ??= sweep()
      .catch((error) => options.app.log.warn(error, 'plugin recovery failed'))
      .finally(() => {
        sweeping = undefined;
      });
  }, 3000);
  timer.unref();
  options.app.addHook('onClose', async () => {
    clearInterval(timer);
    await sweeping;
    await owner.close();
  });
  if (bundleHost) options.app.addHook('onClose', () => bundleHost.close());
  return {
    store,
    service,
    owner,
    clientAssets,
    bundleHost,
    hostBundles,
    localFiles,
    prepareLocalBundle: options.prepareLocalBundle
  };
}
