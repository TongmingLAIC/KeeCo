import { requestOwner } from './host.js';
import type { ArtifactService } from '@keeco/artifacts';
import type { PluginOwner } from '@keeco/contracts';
import {
  capabilityConnections,
  documentAssetLocalization,
  localizedAssetField,
  mcpFrameworks,
  mcpRegistrationDocumentSchema,
  pluginAccessChangeSchema,
  releasePluginDeclaration,
  storedBuiltinPackageName,
  UnsupportedManifestPluginDeclaration
} from '@keeco/contracts';
import { sha256BytesHex, sha256Hex } from '@keeco/contracts/sha256';
import { newEntityId } from '@keeco/ids';
import {
  importManifestPackage,
  parseAgentPluginPackage,
  toBundlePackageSupply,
  toStandardPackageSupply
} from '@keeco/imports';
import type { ManagedPluginService } from '@keeco/plugin-platform';
import {
  StandardPluginError,
  StandardPluginRefusal,
  standardPluginControlRoutes,
  standardPluginRefusal,
  publicPluginRevision,
  type StandardActor,
  type StandardPluginRouteContext,
  type StandardPackageSupply,
  type StandardPluginService
} from '@keeco/plugin-platform';
import { decodePluginFiles, pluginFilesSchema } from '@keeco/plugins/composition/plugin-upload';
import {
  platformCatalogBundles,
  type Composition,
  type RuntimePluginControls
} from '@keeco/plugins/composition';
import {
  installedPreviousLinkeeMem,
  isShippedLinkeeMemDigest,
  linkeeMemInstallRevision
} from '@keeco/plugins/memory/host/offer';
import { memoryRegistryProjection } from '@keeco/plugins/memory/host/registry';
import {
  hostedMemoryDeclaration,
  linkeeMemConnection,
  memoryManagement,
  type MemoryLibraryRegistration,
  type MemoryServerStatus
} from '@keeco/plugins/memory/public';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { mountHostRoutes } from './host-routes.js';
import {
  initializeHostBundle,
  isHostBundleInstallation,
  type HostBundle
} from './builtin-bundles.js';
import {
  customMcpSchema,
  customMcpSupplies,
  isStandaloneMcpInstallation
} from './custom-mcp-connector.js';
import { resolvePluginProvider } from './declared-bundle-access.js';
import type { MemoryLibraryBinding } from './memory-library-content.js';
import { ownedMemoryLibraryComponent } from './memory-library-tools.js';
import { skillPluginSupply } from './skill-plugin-supply.js';
import {
  keecoCreationCatalogProduct,
  standardPluginCatalogEntry
} from './standard-plugin-catalog-entry.js';

import { connectedComponentIds, mcpRegistry, type McpRegistrySources } from './mcp-registry.js';

const personalCatalogOwner = (request: FastifyRequest): PluginOwner | null => requestOwner(request);

export interface StandardPluginRoutesOptions {
  localFiles?: import('./local-resource-directory.js').LocalResourceView;
  mcpRegistry?: McpRegistrySources;
  memoryServer?: {
    detect?(): Promise<{ url: string; requiresAuthorization?: true } | undefined>;
    status(actor: StandardActor): Promise<MemoryServerStatus>;
    start?(
      actor: StandardActor,
      installationId: string,
      endpoint?: string,
      mode?: 'server'
    ): Promise<void>;
    stop?(actor: StandardActor): Promise<void>;
    peers?(): Promise<{ endpoint: string }[]>;
  };
  /** Explicitly composed persistent service. No memory/default-authority fallback. */
  service: StandardPluginService;
  hostBundles?: readonly HostBundle[] | undefined;
  platformEntries?(actor: StandardActor): ReturnType<Composition['snapshot']>;
  runtimeControls?: Pick<RuntimePluginControls, 'view'>;
  cordisInventory?(
    actor: StandardActor
  ): Promise<import('@keeco/contracts').CordisInventoryEntry[]>;
  syncShippedRevisions?: boolean;
  onBuiltinInstalled?(packageKey: string, installationId: string): void;
  sharedMcpPackages?: readonly string[] | undefined;
  documents?: Pick<ArtifactService, 'open'> & Partial<Pick<ArtifactService, 'get'>>;
  connections?(): import('@keeco/connections').ConnectionsHost | undefined;
  connectedMcp?(actor: StandardActor): Promise<
    readonly {
      installationId: string;
      controlVersion: number;
      packageDigest: string;
      componentId: string;
    }[]
  >;
  skillOrigins?(request: FastifyRequest): Promise<
    readonly {
      installationId: string;
      packageId: string;
      label: string;
    }[]
  >;
  builtins?: readonly (({ bundle: HostBundle } | { agentPlugin: StandardPackageSupply }) & {
    key: string;
    personalOnly?: boolean;
    available?(): Promise<boolean>;
    managedService?: ManagedPluginService;
    scope(actor: StandardActor): Promise<'tenant' | 'user'>;
    presentation?(actor: StandardActor): Promise<{
      localAccounts?: boolean;
      calendarSource?: string;
      enterpriseId?: string;
      onlineConfigurationKey?: string;
      configurationTenantId?: string;
    }>;
  })[];
  browsableMemoryLibraries?(
    actor: StandardActor
  ): Promise<ReadonlyMap<string, MemoryLibraryBinding>>;
  customMcpPrograms?(): readonly string[];
  resolveActor(request: FastifyRequest): Promise<StandardActor | null> | StandardActor | null;
}

export type { ManagedPluginService } from '@keeco/plugin-platform';

const bodySchema = z.strictObject({
  format: z.enum(['agent-plugins', 'bundle', 'skill', 'keeco-manifest']).optional(),
  idempotencyKey: z.string().min(1).max(200),
  expectedHeadDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  /** The caller developed these bytes and saves them from the creator center. */
  authored: z.boolean().optional(),
  checkForReplacement: z.boolean().optional(),
  files: pluginFilesSchema,
  directories: z.array(z.string().min(1).max(1024)).max(4096).optional()
});
const installSchema = z.strictObject({
  packageId: z.string().min(1),
  idempotencyKey: z.string().min(1).max(200),
  scopeKind: z.enum(['tenant', 'workspace', 'user']).optional(),
  scopeId: z.string().min(1).nullable().optional()
});
function error(
  reply: FastifyReply,
  code: string,
  status: number,
  reason?: StandardPluginError['reason']
) {
  return reply.code(status).send({ error: { code, ...(reason ? { reason } : {}) } });
}
/** Root registers only after authenticated actor resolver + durable store + Artifact service composition. */
export function registerStandardPluginRoutes(
  app: FastifyInstance,
  options: StandardPluginRoutesOptions
): void {
  const offers = (options.builtins ?? []).map((offer) => ({
    ...offer,
    supply: 'bundle' in offer ? offer.bundle.supply : offer.agentPlugin
  }));
  const hostOffers = offers.filter((offer) => 'bundle' in offer);
  const available = (offer: (typeof offers)[number]) =>
    offer.available?.().catch(() => false) ?? true;
  const unavailablePackages = async () => {
    const unavailable = new Set<string>();
    await Promise.all(
      offers
        .filter((offer) => offer.available)
        .map(async (offer) => {
          if (!(await available(offer))) unavailable.add(offer.supply.packageKey);
        })
    );
    return unavailable;
  };
  const bundles = options.hostBundles ?? hostOffers.map((offer) => offer.bundle);
  const platformProducts = [
    ...platformCatalogBundles.map(({ supply, entries }) => ({
      entries,
      inactiveState: 'failed' as const,
      product: {
        ...standardPluginCatalogEntry(supply, platformCatalogBundles),
        key: supply.packageKey.replace(/^@keeco\/plugins\//, ''),
        packageKey: supply.packageKey,
        digest: supply.digest,
        version: supply.originalVersion
      }
    })),
    keecoCreationCatalogProduct
  ];
  const coreOffer = offers.find((offer) => offer.key === 'memory' && 'agentPlugin' in offer);
  async function startMemoryServer(
    actor: StandardActor,
    reply: FastifyReply,
    installation: Awaited<ReturnType<StandardPluginService['install']>>,
    endpoint?: string,
    mode?: 'server'
  ) {
    if (installation.observedState === 'tombstoned')
      return error(reply, 'memory_install_failed', 409);
    if (!options.memoryServer) return error(reply, 'memory_server_unavailable', 503);
    if (options.memoryServer.start) {
      await options.service.assertAction(actor, 'enable', { installationId: installation.id });
      try {
        await options.memoryServer.start(actor, installation.id, endpoint, mode);
      } catch (cause) {
        if (cause instanceof StandardPluginError && cause.code === 'unauthorized') throw cause;
        if (cause instanceof Error && cause.message === 'linkeemem_endpoint_changed')
          return error(reply, 'memory_target_changed', 409);
        if (cause instanceof Error && cause.message === 'linkeemem_discovery_unavailable')
          return error(reply, 'memory_discovery_failed', 503);
        // The cause stays with the status the client reads next. Keep its code in the log.
        reply.log.warn(
          { code: (cause as { code?: unknown })?.code ?? (cause as Error)?.message },
          'Memory server start failed'
        );
        // A concurrent start may have finished. Return the observed state.
      }
    }
    const observed = await options.memoryServer.status(actor).catch(() => null);
    const server: MemoryServerStatus | null | undefined =
      mode === 'server' ? (observed?.localServer ?? observed) : observed;
    if (
      server?.state === 'client' &&
      (server.reason === 'connection' || (endpoint && !server.requiresAuthorization))
    )
      return error(reply, 'memory_client_failed', 502);
    if (
      server &&
      (mode === 'server'
        ? ['running', 'embedded']
        : ['running', 'embedded', 'client', 'connected']
      ).includes(server.state)
    )
      return { ...installation, server };
    if (server?.state === 'unavailable' && server.reason === 'host')
      return error(reply, 'memory_server_unavailable', 503);
    return error(
      reply,
      server?.reason === 'discovery'
        ? 'memory_discovery_failed'
        : server?.reason === 'listener'
          ? 'memory_listener_failed'
          : 'memory_engine_failed',
      503
    );
  }
  async function startManagedService(
    service: ManagedPluginService,
    actor: StandardActor,
    reply: FastifyReply,
    installation: Awaited<ReturnType<StandardPluginService['install']>>
  ) {
    await options.service.assertAction(actor, 'enable', { installationId: installation.id });
    const result = await service.start(actor, installation);
    return 'server' in result
      ? { ...installation, server: result.server }
      : error(reply, result.code, result.status);
  }
  async function registerMcp(
    actor: StandardActor,
    { supply, packageKey, name, server, library }: ReturnType<typeof customMcpSupplies>[number],
    personalOwner?: NonNullable<ReturnType<typeof personalCatalogOwner>>
  ) {
    const target = 'url' in server && server.type !== 'sse' ? new URL(server.url) : undefined;
    if (coreOffer && target && /^(127(?:\.\d+){3}|\[::1\])$/.test(target.hostname)) {
      const state = await options.memoryServer?.status(actor);
      if (state?.endpoint === target.href && state.installationId) {
        const { installation, revision } = await options.service.inspect(
          actor,
          state.installationId
        );
        return {
          installationId: installation.id,
          packageId: revision.packageId,
          packageKey: revision.packageKey,
          name,
          status: installation.observedState
        };
      }
      if (!library && options.memoryServer?.detect) {
        const detected = await options.memoryServer.detect().catch(() => undefined);
        if (detected?.url === target.href) return null;
      }
    }
    const revision = await options.service.importPackage(
      actor,
      supply,
      `${packageKey}:import`,
      null,
      personalOwner ?? undefined,
      { channel: 'local' }
    );
    const installation = await options.service.install(actor, {
      packageId: revision.packageId,
      idempotencyKey: `${packageKey}:install`,
      scopeKind: 'user',
      scopeId: actor.subjectId
    });
    return {
      installationId: installation.id,
      packageId: revision.packageId,
      packageKey,
      name,
      status: installation.observedState
    };
  }
  const handler =
    (
      run: (actor: StandardActor, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>
    ) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (options.service.durability === 'memory')
        return error(reply, 'persistent_platform_required', 503);
      const actor = await options.resolveActor(request);
      if (!actor) return error(reply, 'unauthenticated', 401);
      try {
        return await run(actor, request, reply);
      } catch (cause) {
        if (cause instanceof z.ZodError) return error(reply, 'invalid_request', 400);
        if (cause instanceof StandardPluginError) {
          const status =
            cause.code === 'unauthorized'
              ? 403
              : cause.code === 'not_found'
                ? 404
                : cause.code === 'owner_unavailable'
                  ? 503
                  : cause.code === 'activation_failed' || cause.code === 'release_failed'
                    ? 502
                    : cause.code === 'invalid_package'
                      ? 400
                      : 409;
          if (cause.reason === 'manifest_dependency_unresolved')
            return reply
              .code(status)
              .send({ error: { code: cause.code, reason: cause.reason, message: cause.message } });
          return error(reply, cause.code, status, cause.reason);
        }
        return error(reply, 'standard_operation_failed', 500);
      }
    };
  app.get(
    '/api/v1/standard-plugins/capabilities',
    handler(async (actor, request, reply) => {
      if ((request.query as { scope?: string }).scope === 'own') {
        const owner = personalCatalogOwner(request);
        if (!owner || !(await options.service.isCatalogOwner(actor, owner)))
          return error(reply, 'personal_plugin_catalog_required', 403);
      }
      await options.service.assertAction(actor, 'import');
      return { import: true, catalog: true };
    })
  );
  const personalCatalog = async (actor: StandardActor, request: FastifyRequest) => {
    const owner = personalCatalogOwner(request);
    return !!owner && options.service.isCatalogOwner(actor, owner);
  };
  const listPackages = async (actor: StandardActor, request: FastifyRequest) => {
    const personal = offers.some((offer) => offer.personalOnly)
      ? await personalCatalog(actor, request)
      : false;
    const installations = await options.service.listInstallations(actor);
    const unavailable = await unavailablePackages();
    const visible = offers.filter(
      (offer) => (!offer.personalOnly || personal) && !unavailable.has(offer.supply.packageKey)
    );
    // Keep installed revisions manageable when a host loses support, not every imported revision.
    const retained = new Set(
      installations
        .filter(({ installation }) => installation.observedState !== 'tombstoned')
        .map(({ installation }) => installation.packageId)
    );
    const files = await options.localFiles?.({
      tenantId: actor.tenantId,
      userId: actor.subjectId
    });
    const revisions = (await options.service.listRevisions(actor)).filter(
      (revision) =>
        storedBuiltinPackageName(revision.packageKey) !== '@keeco/plugins/files' &&
        (!unavailable.has(storedBuiltinPackageName(revision.packageKey)) ||
          retained.has(revision.packageId)) &&
        (!files?.has(revision.packageId) || files.get(revision.packageId)?.state === 'available')
    );
    const previousMemory =
      coreOffer && (await installedPreviousLinkeeMem(options.service, actor, revisions));
    const mounted = options.platformEntries?.(actor) ?? [];
    const runtimeControl = async (key: string) => {
      const control = await options.runtimeControls?.view(key);
      if (control?.available)
        return {
          key: control.key,
          revision: control.revision,
          active: control.active,
          status: control.status
        };
    };
    const memoryControl =
      coreOffer &&
      mounted.some((row) => row.registered && row.runtime?.key === memoryManagement.key)
        ? await runtimeControl(memoryManagement.key)
        : undefined;
    const memoryLifecycle = memoryControl ? { runtimeControl: memoryControl } : {};
    // Developing a package is a fact about the package: a release imported plainly later keeps it.
    const authored = new Set(
      revisions
        .filter(
          (revision) =>
            revision.acquisition?.channel === 'authored' ||
            revision.acquisition?.channel === 'generated'
        )
        .map((revision) => revision.packageKey)
    );
    // An imported head keeps its own manifest and installation/upgrade path.
    const catalogOffers = visible.filter((offer) => {
      if ('bundle' in offer || offer.managedService) return true;
      const head = revisions.find((revision) => revision.packageKey === offer.supply.packageKey);
      return (
        !head ||
        head.digest === offer.supply.digest ||
        (offer === coreOffer && isShippedLinkeeMemDigest(head.digest))
      );
    });
    const packages = await Promise.all(
      revisions.map(async (revision) => {
        const disk = files?.get(revision.packageId);
        const host = visible.find(
          (row) =>
            row.supply.packageKey === revision.packageKey &&
            (row.supply.digest === revision.digest ||
              (row === coreOffer && isShippedLinkeeMemDigest(revision.digest)))
        );
        return {
          packageId: revision.packageId,
          packageKey: revision.components.some((part) => part.kind === 'bundle-host')
            ? storedBuiltinPackageName(revision.packageKey)
            : revision.packageKey,
          ...(options.sharedMcpPackages?.includes(revision.packageKey)
            ? { sharesMcpTools: true }
            : {}),
          originalVersion: revision.originalVersion,
          digest: revision.digest,
          ...(disk ? { localPath: disk.path } : {}),
          ...(authored.has(revision.packageKey) ? { authored: true } : {}),
          ...(host
            ? {
                ...host.managedService?.catalog,
                ...(host === coreOffer ? memoryLifecycle : {}),
                builtin: host.key,
                ...(await host.presentation?.(actor))
              }
            : {}),
          ...standardPluginCatalogEntry(publicPluginRevision(revision), bundles, host?.supply),
          ...(unavailable.has(storedBuiltinPackageName(revision.packageKey))
            ? { hostRequirement: 'desktop-host' as const }
            : {})
        };
      })
    );
    const platformPlugins = (
      await Promise.all(
        platformProducts.map(async ({ entries, inactiveState, product }) => {
          const roots = entries.map((entry) =>
            mounted.find((row) => row.id === entry.id && row.name === entry.name)
          );
          if (!roots.every((root) => root?.registered)) return null;
          const runtime = roots.length === 1 ? roots[0]?.runtime : undefined;
          const control = runtime?.management ? await runtimeControl(runtime.key) : undefined;
          const platformState =
            control?.status === 'disabled'
              ? 'installed_disabled'
              : control?.status === 'failed'
                ? 'failed'
                : (control?.active ?? roots.every((root) => root?.active))
                  ? 'active'
                  : inactiveState;
          return {
            ...product,
            platformState,
            ...(control ? { runtimeControl: control } : {})
          };
        })
      )
    ).filter((product) => product !== null);
    // Which connection plugins run for this user decides which sources the catalog offers.
    const connections = capabilityConnections(installations);
    return {
      packages,
      connections,
      ...(platformPlugins.length ? { platformPlugins } : {}),
      ...(catalogOffers.length
        ? {
            builtins: catalogOffers.map(({ key, supply, managedService }) => {
              const revision = key === coreOffer?.key && previousMemory ? previousMemory : supply;
              return {
                ...standardPluginCatalogEntry(revision, bundles, supply),
                ...managedService?.catalog,
                ...(key === coreOffer?.key ? memoryLifecycle : {}),
                key,
                packageKey: revision.packageKey,
                digest: revision.digest,
                version: revision.originalVersion
              };
            })
          }
        : {})
    };
  };
  async function readCatalogAsset(
    actor: StandardActor,
    asset: { artifactId: string; sizeBytes: number; digest: string },
    maxBytes: number
  ) {
    if (!options.documents)
      throw new StandardPluginError('owner_unavailable', 'Package assets unavailable');
    const { record, stream } = await options.documents.open(actor.tenantId, asset.artifactId);
    if (
      record.digest !== asset.digest ||
      record.sizeBytes !== asset.sizeBytes ||
      asset.sizeBytes > maxBytes
    )
      throw new StandardPluginError('asset_unavailable', 'Package asset changed');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > asset.sizeBytes)
        throw new StandardPluginError('asset_unavailable', 'Invalid asset size');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (size !== asset.sizeBytes || `sha256:${sha256BytesHex(bytes)}` !== asset.digest)
      throw new StandardPluginError('asset_unavailable', 'Invalid asset digest');
    return bytes;
  }
  app.get(
    '/api/v1/standard-plugins/packages/:id/icons/:artifactId',
    // Binary icon asset download: bytes stay untouched by the response
    // compression registered in app-core.
    { compress: false },
    handler(async (actor, request, reply) => {
      const { id, artifactId } = z
        .object({ id: z.uuid(), artifactId: z.uuid() })
        .parse(request.params);
      const { asset, mediaType } = await options.service.iconAsset(actor, id, artifactId);
      const bytes = await readCatalogAsset(actor, asset, 8 * 1024 * 1024);
      return reply
        .header('cache-control', 'private, no-store')
        .header('content-security-policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'")
        .header('x-content-type-options', 'nosniff')
        .header('content-disposition', 'attachment')
        .type(mediaType)
        .send(bytes);
    })
  );
  app.get(
    '/api/v1/standard-plugins/packages/:id/skill-document',
    handler(async (actor, request, reply) => {
      const { id } = z.object({ id: z.uuid() }).parse(request.params);
      const { component } = z
        .object({ component: z.string().min(1).max(256) })
        .parse(request.query);
      const asset = await options.service.skillDocumentAsset(actor, id, component);
      const bytes = await readCatalogAsset(actor, asset, 2 * 1024 * 1024);
      return reply
        .header('cache-control', 'private, no-store')
        .send({ content: bytes.toString('utf8') });
    })
  );
  if (coreOffer) {
    app.get(
      '/api/v1/standard-plugins/builtins/memory/peers',
      handler(async (actor, _request, reply) => {
        await options.service.assertAction(actor, 'read');
        reply.header('cache-control', 'private, no-store');
        if (!options.memoryServer?.peers) return error(reply, 'memory_server_unavailable', 503);
        try {
          return { peers: await options.memoryServer.peers() };
        } catch {
          return error(reply, 'memory_discovery_failed', 503);
        }
      })
    );
    app.post(
      '/api/v1/standard-plugins/builtins/memory/server/stop',
      handler(async (actor, _request, reply) => {
        const receipt = (await options.service.listInstallations(actor)).find(
          ({ installation, revision }) =>
            isShippedLinkeeMemDigest(revision.digest) &&
            installation.scopeKind === 'user' &&
            installation.scopeId === actor.subjectId &&
            installation.observedState !== 'tombstoned'
        );
        if (!options.memoryServer?.stop) return error(reply, 'memory_server_unavailable', 409);
        await options.service.assertAction(
          actor,
          'disable',
          receipt
            ? { installationId: receipt.installation.id }
            : {
                packageKey: coreOffer.supply.packageKey,
                scopeKind: 'user',
                scopeId: actor.subjectId
              }
        );
        await options.memoryServer.stop(actor);
        return options.memoryServer.status(actor);
      })
    );
    app.get(
      '/api/v1/standard-plugins/builtins/memory/server',
      handler(async (actor, request, reply) => {
        await options.service.assertAction(actor, 'read');
        reply.header('cache-control', 'private, no-store');
        if (
          (request.query as { prepare?: string }).prepare === '1' &&
          options.memoryServer?.detect
        ) {
          const endpoint = await options.memoryServer.detect();
          if (endpoint)
            return {
              state: 'client',
              endpoint: endpoint.url,
              ...(endpoint.requiresAuthorization ? { requiresAuthorization: true } : {})
            };
        }
        return options.memoryServer
          ? options.memoryServer.status(actor)
          : { state: 'unavailable', reason: 'host' };
      })
    );
  }
  for (const offer of offers) {
    const managed = offer.managedService;
    if (!managed) continue;
    app.get(
      `/api/v1/standard-plugins/builtins/${offer.key}/server`,
      handler(async (actor, _request, reply) => {
        await options.service.assertAction(actor, 'read');
        reply.header('cache-control', 'private, no-store');
        return managed.status(actor);
      })
    );
  }
  if (offers.length) {
    app.post(
      '/api/v1/standard-plugins/builtins/:key/install',
      handler(async (actor, request, reply) => {
        const { key } = z.object({ key: z.string() }).parse(request.params);
        const host = offers.find((row) => row.key === key);
        if (!host || (host.personalOnly && !(await personalCatalog(actor, request))))
          throw new StandardPluginError('not_found', 'Unknown shipped plugin');
        const scopeKind = await host.scope(actor);
        await options.service.assertAction(actor, 'install', {
          packageKey: host.supply.packageKey,
          scopeKind,
          scopeId: scopeKind === 'tenant' ? null : actor.subjectId
        });
        if (!(await available(host)))
          throw new StandardPluginError('not_found', 'Unknown shipped plugin');
        if ('agentPlugin' in host) {
          if (actor.subjectKind !== 'user')
            throw new StandardPluginError('unauthorized', 'A personal owner is required');
          const {
            idempotencyKey = newEntityId(),
            mcpServers,
            mode
          } = z
            .strictObject({
              idempotencyKey: installSchema.shape.idempotencyKey.optional(),
              mode: z.literal('server').optional(),
              $schema: mcpRegistrationDocumentSchema.shape.$schema,
              mcpServers: mcpRegistrationDocumentSchema.shape.mcpServers.optional()
            })
            .parse(request.body ?? {});
          let endpoint: string | undefined;
          if (mcpServers) {
            const servers = Object.values(mcpServers);
            const server = servers[0];
            if (
              host !== coreOffer ||
              mode ||
              servers.length !== 1 ||
              !server ||
              !('url' in server) ||
              server.type === 'sse' ||
              Object.keys(server.headers ?? {}).length
            )
              return error(reply, 'invalid_package', 400);
            const target = new URL(server.url);
            if (
              !['http:', 'https:'].includes(target.protocol) ||
              target.username ||
              target.password ||
              target.hash ||
              target.search
            )
              return error(reply, 'invalid_package', 400);
            endpoint = target.href;
          }
          let installation;
          try {
            // The install click selects the current shipped revision. Keep
            // the old immutable revision, and advance its head with a CAS.
            const managedHead = host.managedService
              ? ((await options.service.listRevisions(actor))
                  .filter((row) => row.packageKey === host.supply.packageKey)
                  .sort((a, b) => b.sequence - a.sequence)[0]?.digest ?? null)
              : null;
            const revision =
              host === coreOffer
                ? await linkeeMemInstallRevision(options.service, actor)
                : await options.service.importPackage(
                    actor,
                    host.supply,
                    'shipped:' +
                      host.supply.digest +
                      (host.managedService ? ':' + (managedHead ?? 'new') : ''),
                    managedHead,
                    undefined,
                    { channel: 'builtin' }
                  );
            const scopeId = scopeKind === 'user' ? actor.subjectId : null;
            const previous = host.managedService
              ? (await options.service.listInstallations(actor)).find(
                  ({ installation, revision: installed }) =>
                    installed.packageKey === revision.packageKey &&
                    installation.scopeKind === scopeKind &&
                    installation.scopeId === scopeId &&
                    installation.observedState !== 'tombstoned'
                )
              : undefined;
            installation =
              previous && previous.installation.packageId !== revision.packageId
                ? await options.service.upgrade(
                    actor,
                    previous.installation.id,
                    previous.installation.controlVersion,
                    revision.packageId
                  )
                : await options.service.install(actor, {
                    packageId: revision.packageId,
                    idempotencyKey,
                    scopeKind,
                    scopeId
                  });
          } catch (cause) {
            if (
              host !== coreOffer ||
              (cause instanceof StandardPluginError && cause.code === 'unauthorized')
            )
              throw cause;
            return error(reply, 'memory_install_failed', 409);
          }
          return host === coreOffer
            ? startMemoryServer(actor, reply, installation, endpoint, mode)
            : host.managedService
              ? startManagedService(host.managedService, actor, reply, installation)
              : installation;
        }
        const { idempotencyKey } = z
          .object({ idempotencyKey: installSchema.shape.idempotencyKey.optional() })
          .parse(request.body ?? {});
        const result = await initializeHostBundle(options.service, actor, host.bundle, {
          scopeKind,
          enabled: false,
          reinstallKey: sha256Hex(idempotencyKey ?? newEntityId())
        });
        const state = await options.service.inspect(actor, result.id);
        if (state.revision.digest !== host.supply.digest)
          throw new StandardPluginError(
            'conflict',
            'Installed revision differs from the shipped bundle'
          );
        options.onBuiltinInstalled?.(state.revision.packageKey, state.installation.id);
        return result;
      })
    );
  }
  app.get(
    '/api/v1/standard-plugins/updates',
    handler(async (actor) => {
      const packageKeys = await options.service.updatablePackages(
        actor,
        new Map(hostOffers.map(({ supply }) => [supply.packageKey, supply.digest]))
      );
      const unavailable = await unavailablePackages();
      return { packageKeys: packageKeys.filter((key) => !unavailable.has(key)) };
    })
  );
  const listInstallations = async (actor: StandardActor, request: FastifyRequest) => {
    const rows = (await options.service.listInstallations(actor)).filter(
      (row) => storedBuiltinPackageName(row.revision.packageKey) !== '@keeco/plugins/files'
    );
    const inventory = (request.query as { inventory?: string }).inventory;
    const memory =
      coreOffer && rows.some((row) => isShippedLinkeeMemDigest(row.revision.digest))
        ? await options.memoryServer?.status(actor)
        : undefined;
    const ready =
      inventory === 'mcp' &&
      rows.some((row) => row.revision.components.some((c) => c.kind === 'mcp-server'))
        ? ((await options.connectedMcp?.(actor)) ?? [])
        : [];
    const origins = inventory === 'skills' ? ((await options.skillOrigins?.(request)) ?? []) : [];

    const shipped = new Map(
      options.hostBundles?.map(({ supply }) => [supply.packageKey, supply.digest])
    );
    return rows.map((row) => {
      const { installation, revision } = row;
      const digest = shipped.get(revision.packageKey);
      const skillOrigin = origins.find(
        (o) => o.installationId === installation.id && o.packageId === revision.packageId
      );
      const inventoryRow = {
        ...row,
        revision: publicPluginRevision(revision),
        ...(options.service.canRemoveLocalFiles(actor, installation, revision)
          ? { localFilesRemovable: true }
          : {}),
        ...(isStandaloneMcpInstallation(revision.packageKey, installation.idempotencyKey) &&
        memory?.installationId !== installation.id
          ? { standaloneMcp: true }
          : {}),
        ...(revision.components.some((part) => part.kind === 'bundle-host')
          ? {
              revision: {
                ...publicPluginRevision(revision),
                packageKey: storedBuiltinPackageName(revision.packageKey)
              }
            }
          : {}),
        ...(memory?.installationId === installation.id && memory.endpoint
          ? { memoryEndpoint: memory.endpoint }
          : {}),
        ...(skillOrigin ? { skillOrigin: skillOrigin.label } : {}),
        ...(inventory === 'mcp'
          ? {
              connectedComponentIds: connectedComponentIds(row, ready)
            }
          : {})
      };
      return options.syncShippedRevisions &&
        digest &&
        installation.scopeKind === 'user' &&
        installation.scopeId === actor.subjectId &&
        isHostBundleInstallation(installation.idempotencyKey, revision.packageKey, 'user')
        ? { ...inventoryRow, managedRevisionDigest: digest }
        : inventoryRow;
    });
  };
  app.get(
    '/api/v1/standard-plugins/mcp-registry',
    handler(async (actor, request, reply) => {
      reply.header('cache-control', 'private, no-store');
      const owner = request.localActor;
      const inventory =
        owner && owner.userId === actor.subjectId && owner.tenantId === actor.tenantId
          ? await options.mcpRegistry?.local?.(owner.ownerId)
          : undefined;
      const registryOptions = {
        ...options,
        registryProjections: [memoryRegistryProjection(options.memoryServer)]
      };
      const entries = await mcpRegistry(
        actor,
        inventory
          ? {
              ...registryOptions,
              mcpRegistry: {
                ...options.mcpRegistry,
                listeners: inventory.listeners,
                discovery: [...(options.mcpRegistry?.discovery ?? []), ...inventory.listeners]
              }
            }
          : registryOptions
      );
      const outbound = await options.mcpRegistry?.outbound?.(actor);
      return {
        entries,
        ...(inventory ? { local: inventory } : {}),
        ...(outbound ? { outbound } : {})
      };
    })
  );
  app.get(
    '/api/v1/standard-plugins/mcp-registry/client-installations',
    handler(async (actor, request, reply) => {
      reply.header('cache-control', 'private, no-store');
      const owner = request.localActor;
      if (
        !owner ||
        owner.userId !== actor.subjectId ||
        owner.tenantId !== actor.tenantId ||
        !options.mcpRegistry?.installations
      )
        return error(reply, 'personal_host_required', 403);
      return { installations: await options.mcpRegistry.installations() };
    })
  );
  app.post(
    '/api/v1/standard-plugins/mcp-registry/framework',
    handler(async (actor, request, reply) => {
      reply.header('cache-control', 'private, no-store');
      if (
        !request.localActor ||
        request.localActor.userId !== actor.subjectId ||
        request.localActor.tenantId !== actor.tenantId ||
        !options.mcpRegistry?.framework
      )
        return error(reply, 'personal_host_required', 403);
      const input = z
        .strictObject({
          framework: z.enum(mcpFrameworks),
          consent: z.literal(true)
        })
        .safeParse(request.body);
      if (!input.success) return error(reply, 'framework_consent_required', 400);
      try {
        return await options.mcpRegistry.framework(input.data.framework);
      } catch {
        return error(reply, 'framework_config_unreadable', 422);
      }
    })
  );
  app.get(
    '/api/v1/standard-plugins/mcp-registrations',
    handler(async (actor, request, reply) => {
      if (
        (request.query as { integration?: string }).integration === linkeeMemConnection.serverName
      ) {
        reply.header('Cache-Control', 'private, no-store');
        const rows = await options.service.listInstallations(actor, 'mcp-server');
        const coreState =
          coreOffer && rows.some((row) => isShippedLinkeeMemDigest(row.revision.digest))
            ? await options.memoryServer?.status(actor)
            : undefined;
        const local = coreState?.localServer ?? coreState;
        const owned = rows.flatMap(({ installation, revision }) => {
          if (
            coreOffer &&
            isShippedLinkeeMemDigest(revision.digest) &&
            coreState?.installationId !== installation.id
          )
            return [];
          const component = ownedMemoryLibraryComponent(actor, { installation, revision });
          const config = component?.descriptor.config;
          if (
            config &&
            typeof config === 'object' &&
            'url' in config &&
            config.url === hostedMemoryDeclaration &&
            local?.libraryId !== installation.id
          )
            return [];
          return component ? [{ installation, revision, component }] : [];
        });
        const isEnabled = (status: string) => ['active', 'partially_active'].includes(status);
        const ready = owned.some(({ installation }) => isEnabled(installation.observedState))
          ? await options.browsableMemoryLibraries?.(actor)
          : undefined;
        const connections = owned.map(
          ({ installation, revision, component }): MemoryLibraryRegistration => {
            const candidate = ready?.get(installation.id);
            const binding =
              isEnabled(installation.observedState) &&
              candidate?.packageDigest === revision.digest &&
              candidate.controlVersion === installation.controlVersion
                ? candidate
                : undefined;
            const config = component.descriptor.config;
            const url =
              config &&
              typeof config === 'object' &&
              'url' in config &&
              typeof config.url === 'string'
                ? URL.parse(config.url)
                : null;
            const access = binding?.access ?? {
              sections: [],
              createExperience: false,
              saveSkill: false
            };
            return {
              installationId: installation.id,
              packageId: revision.packageId,
              packageKey: revision.packageKey,
              ...(local?.libraryId === installation.id ? { hostedMemory: true as const } : {}),
              ...(coreState?.installationId === installation.id
                ? { coreMemoryClient: true as const }
                : {}),
              name:
                coreState?.installationId === installation.id
                  ? 'LinkeeMem'
                  : revision.packageKey === linkeeMemConnection.serverName
                    ? localizedAssetField(
                        documentAssetLocalization(revision.originalManifest),
                        'name'
                      )
                    : String(revision.originalManifest.description ?? 'LinkeeMem'),
              status: installation.observedState,
              ...(url && ['https:', 'http:'].includes(url.protocol)
                ? {
                    serverOrigin:
                      local?.libraryId === installation.id && local.engineOrigin
                        ? local.engineOrigin
                        : coreState?.installationId === installation.id && coreState.endpoint
                          ? new URL(coreState.endpoint).origin
                          : url.origin
                  }
                : {}),
              ...(binding ? { availableToolCount: binding.toolCount } : {}),
              access,
              canBrowse: access.sections.length > 0
            };
          }
        );
        return { connections, ...(local?.state === 'starting' ? { hostedStarting: true } : {}) };
      }
      await options.service.assertAction(actor, 'import');
      return { stdioPrograms: options.customMcpPrograms?.() ?? [] };
    })
  );
  app.post(
    '/api/v1/standard-plugins/mcp-registrations',
    handler(async (actor, request, reply) => {
      if (actor.subjectKind !== 'user')
        throw new StandardPluginError('unauthorized', 'A personal owner is required');
      const own = (request.query as { scope?: string }).scope === 'own';
      const personalOwner = own ? personalCatalogOwner(request) : null;
      if (own && (!personalOwner || !(await options.service.isCatalogOwner(actor, personalOwner))))
        return error(reply, 'personal_plugin_catalog_required', 403);
      const input = customMcpSchema.parse(request.body);
      if (input.integration && input.includeSkill && coreOffer)
        return error(reply, 'linkeemem_managed_by_plugin', 409);
      const programs = options.customMcpPrograms?.() ?? [];
      if (
        Object.values(input.mcpServers).some(
          (server) => 'command' in server && !programs.includes(server.command)
        )
      )
        return error(reply, 'mcp_program_unavailable', 400);
      await options.service.assertAction(actor, 'import');
      const registrations = customMcpSupplies(actor, input);
      const plugins = [];
      for (const registration of registrations) {
        const plugin = await registerMcp(actor, registration, personalOwner ?? undefined);
        if (!plugin) return error(reply, 'linkeemem_managed_by_plugin', 409);
        plugins.push(plugin);
      }
      return { plugins, ...(plugins.length === 1 ? { plugin: plugins[0] } : {}) };
    })
  );
  app.post(
    '/api/v1/standard-plugins/imports',
    { bodyLimit: 96 * 1024 * 1024 },
    handler(async (actor, request, reply) => {
      const own = (request.query as { scope?: string }).scope === 'own';
      const personalOwner = own ? personalCatalogOwner(request) : null;
      if (own && (!personalOwner || !(await options.service.isCatalogOwner(actor, personalOwner))))
        return error(reply, 'personal_plugin_catalog_required', 403);
      const body = bodySchema.parse(request.body);
      // Request byte staging is an immutable in-memory snapshot; filesystem roots cannot be supplied.
      const files = decodePluginFiles(body.files);
      const manifestImport =
        body.format === 'keeco-manifest' ||
        (body.format === undefined && files.some((file) => file.path === 'keeco.yaml'));
      const parsed =
        manifestImport || body.format === 'bundle' || body.format === 'skill'
          ? null
          : parseAgentPluginPackage({
              market: 'agent-plugins',
              files,
              ...(body.directories ? { directories: body.directories } : {})
            });
      if (parsed && !parsed.ok) return error(reply, 'invalid_package', 400);
      let supply: StandardPackageSupply;
      let standaloneSkill = body.format === 'skill';
      try {
        if (manifestImport) {
          const target = importManifestPackage(files, body.directories);
          standaloneSkill =
            target.rootKind === 'Skill' && target.supply.format !== 'keeco-manifest';
          supply = target.supply;
        } else
          supply = standaloneSkill
            ? skillPluginSupply(files)
            : parsed?.ok
              ? toStandardPackageSupply(parsed.pkg)
              : toBundlePackageSupply(files);
      } catch (cause) {
        if (cause instanceof UnsupportedManifestPluginDeclaration)
          throw new StandardPluginError('invalid_package', cause.message, cause.reason);
        if (manifestImport && cause instanceof Error)
          return reply
            .code(400)
            .send({ error: { code: 'invalid_package', message: cause.message.slice(0, 2048) } });
        throw new StandardPluginError(
          'invalid_package',
          'Package extension or code inventory is invalid'
        );
      }
      // A package that already has releases keeps its head. A new release names the digest it follows,
      // so a caller who names another one is told the current digest rather than left with a conflict.
      const checkForReplacement = body.checkForReplacement && !standaloneSkill;
      const currentHead = async () => {
        const released = (await options.service.listRevisions(actor)).filter(
          (revision) => revision.packageKey === supply.packageKey
        );
        return !checkForReplacement &&
          released.some((revision) => revision.digest === supply.digest)
          ? undefined
          : released[0]?.digest;
      };
      const conflict = async (expectedHeadDigest: string) => {
        const model = supply.components.some(({ kind }) => kind === 'model-service');
        let installed = checkForReplacement
          ? (await options.service.listInstallations(actor)).find(
              ({ installation, revision }) =>
                revision.packageKey === supply.packageKey &&
                (model
                  ? installation.scopeKind === 'tenant' &&
                    revision.components.some(({ kind }) => kind === 'model-service')
                  : installation.scopeKind === 'user' &&
                    installation.scopeId === actor.subjectId) &&
                installation.observedState !== 'tombstoned'
            )
          : undefined;
        if (model && installed) {
          try {
            await options.service.assertAction(actor, 'upgrade', {
              installationId: installed.installation.id,
              scopeKind: 'tenant'
            });
          } catch (cause) {
            if (!(cause instanceof StandardPluginError && cause.code === 'unauthorized'))
              throw cause;
            installed = undefined;
          }
        }
        return reply.code(409).send({
          error: {
            code: standaloneSkill ? 'skill_version_exists' : 'archive_version_exists',
            expectedHeadDigest,
            ...(installed
              ? {
                  alreadyInstalled: installed.revision.digest === supply.digest,
                  installation: {
                    id: installed.installation.id,
                    packageId: installed.installation.packageId,
                    controlVersion: installed.installation.controlVersion
                  }
                }
              : {})
          }
        });
      };
      if (
        checkForReplacement ||
        standaloneSkill ||
        personalOwner ||
        supply.format === 'keeco-manifest'
      ) {
        await options.service.assertAction(actor, 'import', { packageKey: supply.packageKey });
        const expectedHeadDigest = await currentHead();
        if (expectedHeadDigest && body.expectedHeadDigest !== expectedHeadDigest)
          return conflict(expectedHeadDigest);
      }
      let revision;
      try {
        revision = await options.service.importPackage(
          actor,
          supply,
          body.idempotencyKey,
          body.expectedHeadDigest ?? null,
          personalOwner ?? undefined,
          { channel: body.authored ? 'authored' : 'local' }
        );
      } catch (cause) {
        // Other package formats learn their head the same way once the service holds it back.
        const expectedHeadDigest =
          cause instanceof StandardPluginError && cause.code === 'conflict'
            ? await currentHead()
            : undefined;
        if (!expectedHeadDigest) throw cause;
        return conflict(expectedHeadDigest);
      }
      return { revision: publicPluginRevision(revision), executable: false };
    })
  );
  app.post(
    '/api/v1/standard-plugins/installations',
    handler(async (actor, request, reply) => {
      const body = installSchema.parse(request.body);
      const local = (
        await options.localFiles?.({ tenantId: actor.tenantId, userId: actor.subjectId })
      )?.get(body.packageId);
      if (local && (local.state === 'missing' || local.state === 'invalid'))
        return error(reply, 'local_package_unavailable', 409);
      const { installation: installed, revision } = await options.service.installWithRevision(
        actor,
        {
          packageId: body.packageId,
          idempotencyKey: body.idempotencyKey,
          ...(body.scopeKind !== undefined ? { scopeKind: body.scopeKind } : {}),
          ...(body.scopeId !== undefined
            ? { scopeId: body.scopeId }
            : body.scopeKind === 'user'
              ? { scopeId: actor.subjectId }
              : {})
        }
      );
      if (coreOffer && installed.scopeKind === 'user' && installed.scopeId === actor.subjectId) {
        if (
          isShippedLinkeeMemDigest(revision.digest) &&
          revision.packageKey === coreOffer.supply.packageKey
        )
          return startMemoryServer(actor, reply, installed);
      }
      if (installed.scopeKind === 'user' && installed.scopeId === actor.subjectId) {
        const managed = offers.find(
          (offer) =>
            offer.managedService &&
            offer.supply.packageKey === revision.packageKey &&
            (offer.supply.digest === revision.digest ||
              offer.managedService.previousDigests.has(revision.digest))
        )?.managedService;
        if (managed) return startManagedService(managed, actor, reply, installed);
      }
      return installed;
    })
  );
  app.get(
    '/api/v1/standard-plugins/installations/:id/providers',
    handler(async (actor, request) => {
      const { id } = z.object({ id: z.string() }).parse(request.params);
      const { revision } = await options.service.inspect(actor, id);
      const declaration = releasePluginDeclaration(revision);
      if (declaration?.specVersion !== '1.1') return { providers: [] };
      return {
        providers: await Promise.all(
          (declaration.connections ?? []).map(async (connection) => {
            const resolved = await resolvePluginProvider(
              id,
              connection,
              actor,
              {
                platform: () => options.service,
                isShipped: (key, digest) =>
                  !!options.hostBundles?.some(
                    (b) => b.supply.packageKey === key && b.supply.digest === digest
                  )
              },
              { ...revision, portable: declaration.capabilities.some((c) => c.kind === 'tool') }
            );
            return { alias: connection.id, providerId: resolved.id, manifest: resolved.manifest };
          })
        )
      };
    })
  );
  app.get(
    '/api/v1/standard-plugins/installations/:id/access',
    handler(async (actor, request) => {
      const { id } = z.object({ id: z.string() }).parse(request.params);
      const query = z
        .strictObject({ operation: z.string().min(1), digest: z.string().min(1) })
        .parse(request.query);
      return options.service.capabilityAccess(actor, id, query.operation, query.digest);
    })
  );
  app.post(
    '/api/v1/standard-plugins/installations/:id/access',
    handler(async (actor, request) => {
      const { id } = z.object({ id: z.string() }).parse(request.params);
      const change = pluginAccessChangeSchema.parse(request.body);
      if (change.allowed) {
        await options.service.capabilityAccess(actor, id, change.capability, change.digest);
        const { revision } = await options.service.inspect(actor, id);
        const declaration = releasePluginDeclaration(revision);
        const cap =
          declaration?.specVersion === '1.1' &&
          declaration.capabilities.find((c) => c.id === change.capability);
        if (!cap || cap.kind !== 'tool')
          throw new StandardPluginError('not_found', 'Unknown plugin permission');
        const host = options.connections?.();
        const accounts = cap.permissions.some((p) => p.connection)
          ? await host?.listConnectionsFor({ tenantId: actor.tenantId, userId: actor.subjectId })
          : [];
        for (const [i, permission] of cap.permissions.entries()) {
          const choice = change.choices[i];
          if (!choice)
            throw new StandardPluginError('invalid_package', 'Missing permission selection');
          if (
            permission.target &&
            !permission.connection &&
            permission.resourceType === 'artifact'
          ) {
            const record =
              choice.resourceId &&
              (await options.documents?.get?.(actor.tenantId, choice.resourceId));
            if (!record || record.createdBy !== actor.subjectId || record.status !== 'available')
              throw new StandardPluginError(
                'unauthorized',
                'Resource outside current subject scope'
              );
          }
          if (!permission.connection) continue;
          const declared = declaration.connections?.find((c) => c.id === permission.connection);
          if (!declared || !host)
            throw new StandardPluginError('owner_unavailable', 'Connection provider unavailable');
          const provider = await resolvePluginProvider(
            id,
            declared,
            actor,
            {
              platform: () => options.service,
              isShipped: (key, digest) =>
                !!options.hostBundles?.some(
                  (b) => b.supply.packageKey === key && b.supply.digest === digest
                )
            },
            { ...revision, portable: true }
          );
          const selected = accounts?.find(
            (a) => a.providerId === provider.id && a.connectionId === choice.connectionId
          );
          const identity =
            selected &&
            host.registry
              .providerOf(provider.id)
              ?.hooks.credentialIdentityKind?.({ authMethod: selected.authMethod });
          if (
            !selected ||
            selected.status !== 'active' ||
            (selected.expiresAt && Date.parse(selected.expiresAt) <= Date.now()) ||
            (permission.identities && (!identity || !permission.identities.includes(identity))) ||
            (permission.scopeAlternatives &&
              !permission.scopeAlternatives.some((group) =>
                group.every((s) => selected.grantedScopes.includes(s))
              ))
          )
            throw new StandardPluginError(
              'unauthorized',
              'Selected account does not authorize this operation'
            );
        }
      }
      return options.service.capabilityAccess(actor, id, change.capability, change.digest, change);
    })
  );
  mountHostRoutes(app, standardPluginControlRoutes, {
    async context(request): Promise<StandardPluginRouteContext> {
      if (options.service.durability === 'memory')
        throw new StandardPluginRefusal(503, 'persistent_platform_required');
      const actor = await options.resolveActor(request);
      if (!actor) throw new StandardPluginRefusal(401, 'unauthenticated');
      const inventory = options.cordisInventory;
      return {
        actor,
        service: options.service,
        packages: () => listPackages(actor, request),
        installations: () => listInstallations(actor, request),
        cordis: inventory ? () => inventory(actor) : null
      };
    },
    invalid: () => new StandardPluginRefusal(400, 'invalid_request'),
    failure: standardPluginRefusal,
    refusal: (refused) => ({
      error: {
        code: refused.code,
        ...(refused instanceof StandardPluginRefusal && refused.reason
          ? { reason: refused.reason }
          : {}),
        ...(refused instanceof StandardPluginRefusal && refused.detail
          ? { message: refused.detail }
          : {})
      }
    })
  });
}
