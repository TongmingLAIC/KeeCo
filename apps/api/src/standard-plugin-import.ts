import { requestOwner } from './host.js';
import type { ArtifactService } from '@keeco/artifacts';
import type { PluginOwner } from '@keeco/contracts';
import {
  capabilityConnections,
  mcpFrameworks,
  pluginAccessChangeSchema,
  pluginDigestSchema,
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
  type StandardPluginService,
  type StandardRevision
} from '@keeco/plugin-platform';
import type { McpRegistrationProvider } from '@keeco/plugins/composition/mcp-registry';
import { decodePluginFiles, pluginFilesSchema } from '@keeco/plugins/composition/plugin-upload';
import {
  matchesNativeBinding,
  type Composition,
  type RuntimePluginControls
} from '@keeco/plugins/composition';
import lifecycleProviders, {
  type StandardLifecycle,
  type StandardPluginHosts
} from '@keeco/plugins/composition/bindings/standard.lifecycle';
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
import { skillPluginSupply } from './skill-plugin-supply.js';
import { catalogHidden, standardPluginCatalogEntry } from './standard-plugin-catalog-entry.js';

import {
  connectedComponentIds,
  managedMcpConnections,
  mcpRegistry,
  type McpRegistrySources
} from './mcp-registry.js';

const personalCatalogOwner = (request: FastifyRequest): PluginOwner | null => requestOwner(request);

export interface StandardPluginRoutesOptions extends StandardPluginHosts {
  localFiles?: import('./local-resource-directory.js').LocalResourceView;
  mcpRegistry?: McpRegistrySources;
  /** Explicitly composed persistent service. No memory/default-authority fallback. */
  service: StandardPluginService;
  hostBundles?: readonly HostBundle[] | undefined;
  platformEntries?(actor: StandardActor): ReturnType<Composition['snapshot']>;
  runtimeControls?: Pick<RuntimePluginControls, 'view'>;
  cordisInventory?(
    actor: StandardActor
  ): Promise<import('@keeco/contracts').CordisInventoryEntry[]>;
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
    catalog?: { publisher: string; developer: string; purpose: string };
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
  const lifecycles = new Map<string, StandardLifecycle>();
  for (const provider of lifecycleProviders as readonly StandardLifecycle[]) {
    if (lifecycles.has(provider.packageKey))
      throw new Error('Duplicate builtin lifecycle for ' + provider.packageKey);
    lifecycles.set(provider.packageKey, provider);
  }
  const offers = (options.builtins ?? []).map((offer) => {
    const supply = 'bundle' in offer ? offer.bundle.supply : offer.agentPlugin;
    const provider = 'agentPlugin' in offer && lifecycles.get(supply.packageKey);
    const lifecycle =
      provider && provider.key === offer.key && provider.matches(supply.digest)
        ? provider
        : undefined;
    return { ...offer, supply, lifecycle, hooks: lifecycle?.create(options, options.service) };
  });
  const managedMcp = offers.flatMap(({ hooks }) => (hooks?.managedMcp ? [hooks.managedMcp] : []));
  const hostOffers = offers.filter((offer) => 'bundle' in offer);
  const available = (offer: (typeof offers)[number]) =>
    offer.available?.().catch(() => false) ?? true;
  const unavailablePackages = async (candidates?: ReadonlySet<string>) => {
    const unavailable = new Map<string, (typeof offers)[number]>();
    await Promise.all(
      offers
        .filter(
          (offer) => offer.available && (!candidates || candidates.has(offer.supply.packageKey))
        )
        .map(async (offer) => {
          if (!(await available(offer))) unavailable.set(offer.supply.packageKey, offer);
        })
    );
    return unavailable;
  };
  const hostUnavailable = (
    unavailable: ReadonlyMap<string, (typeof offers)[number]>,
    revision: StandardRevision
  ) => {
    const offer = unavailable.get(storedBuiltinPackageName(revision.packageKey));
    return (
      !!offer &&
      (revision.acquisition?.channel === 'builtin' ||
        ('bundle' in offer
          ? matchesNativeBinding(offer.bundle, revision)
          : offer.supply.digest === revision.digest))
    );
  };
  const bundles = options.hostBundles ?? hostOffers.map((offer) => offer.bundle);
  async function startBuiltin(
    prepared: ReturnType<ReturnType<StandardLifecycle['create']>['prepare']>,
    actor: StandardActor,
    reply: FastifyReply,
    installation: Awaited<ReturnType<StandardPluginService['install']>>
  ) {
    if ('error' in prepared) return error(reply, prepared.error, prepared.status);
    const result = await prepared.start(actor, installation, (code, message) =>
      reply.log.warn({ code }, message)
    );
    return 'server' in result
      ? { ...installation, server: result.server }
      : error(reply, result.error, result.status);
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
    if (target)
      for (const owner of managedMcp) {
        const match = await owner.resolve(actor, target, library);
        if (match === undefined) continue;
        if (match === null) return { conflict: owner.conflict };
        const { installation, revision } = await options.service.inspect(actor, match);
        return {
          installationId: installation.id,
          packageId: revision.packageId,
          packageKey: revision.packageKey,
          name,
          status: installation.observedState
        };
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
    const [personal, installations, history] = await Promise.all([
      offers.some((offer) => offer.personalOnly) ? personalCatalog(actor, request) : false,
      options.service.listInstallations(actor),
      // Refreshing a local directory may import new revisions before we list them.
      options.localFiles ? undefined : options.service.listRevisions(actor)
    ]);
    const [unavailable, files, catalogInstallations] = await Promise.all([
      unavailablePackages(),
      options.localFiles?.({ tenantId: actor.tenantId, userId: actor.subjectId }),
      (request.query as { include?: string }).include === 'installations'
        ? installationViews(actor, request, installations)
        : undefined
    ]);
    const visible = offers.filter(
      (offer) => (!offer.personalOnly || personal) && !unavailable.has(offer.supply.packageKey)
    );
    // Keep installed revisions manageable when a host loses support, not every imported revision.
    const retained = new Set(
      installations
        .filter(({ installation }) => installation.observedState !== 'tombstoned')
        .map(({ installation }) => installation.packageId)
    );
    const revisions: StandardRevision[] = [];
    const heads = new Map<string, StandardRevision>();
    const authored = new Set<string>();
    const needsHost = new Set<StandardRevision>();
    for (const revision of history ?? (await options.service.listRevisions(actor))) {
      if (catalogHidden(revision.packageKey)) continue;
      const disk = files?.get(revision.packageId);
      if (disk && disk.state !== 'available') continue;
      if (hostUnavailable(unavailable, revision)) {
        if (!retained.has(revision.packageId)) continue;
        needsHost.add(revision);
      }
      revisions.push(revision);
      if (!heads.has(revision.packageKey)) heads.set(revision.packageKey, revision);
      // A later plain import does not undo authorship of an earlier release.
      const channel = revision.acquisition?.channel;
      if (channel === 'authored' || channel === 'generated') authored.add(revision.packageKey);
    }
    const previous = new Map<string, StandardRevision>();
    for (const { key, lifecycle } of offers) {
      const pinned = await lifecycle?.previous(options.service, actor, revisions, installations);
      if (pinned) previous.set(key, pinned);
    }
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
    const controls = new Map<string, Awaited<ReturnType<typeof runtimeControl>>>();
    for (const { key, lifecycle } of offers) {
      if (
        lifecycle &&
        mounted.some((row) => row.registered && row.runtime?.key === lifecycle.runtimeKey)
      )
        controls.set(key, await runtimeControl(lifecycle.runtimeKey));
    }
    const controlFor = (key: string) =>
      controls.get(key) ? { runtimeControl: controls.get(key) } : {};
    // An imported head keeps its own manifest and installation/upgrade path.
    const catalogOffers = visible.filter((offer) => {
      const head = heads.get(offer.supply.packageKey);
      return (
        !head ||
        head.digest === offer.supply.digest ||
        head.acquisition?.channel === 'builtin' ||
        offer.lifecycle?.matches(head.digest)
      );
    });
    const packages = await Promise.all(
      revisions.map(async (revision) => {
        const disk = files?.get(revision.packageId);
        const host = visible.find(
          (row) =>
            row.supply.packageKey === revision.packageKey &&
            (row.supply.digest === revision.digest || row.lifecycle?.matches(revision.digest))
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
                ...host.catalog,
                ...host.managedService?.catalog,
                ...controlFor(host.key),
                builtin: host.key,
                ...(await host.presentation?.(actor))
              }
            : {}),
          ...standardPluginCatalogEntry(publicPluginRevision(revision), bundles, host?.supply),
          ...(needsHost.has(revision) ? { hostRequirement: 'desktop-host' as const } : {})
        };
      })
    );
    // Which connection plugins run for this user decides which sources the catalog offers.
    const connections = capabilityConnections(installations);
    return {
      packages,
      connections,
      ...(catalogInstallations && { installations: catalogInstallations }),
      ...(catalogOffers.length
        ? {
            builtins: catalogOffers.map(({ key, supply, managedService, catalog }) => {
              const revision = previous.get(key) ?? supply;
              return {
                ...standardPluginCatalogEntry(revision, bundles, supply),
                ...catalog,
                ...managedService?.catalog,
                ...controlFor(key),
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
  for (const offer of offers) {
    for (const route of offer.hooks?.routes ?? []) {
      const prefix = `/api/v1/standard-plugins/builtins/${offer.key}/`;
      if (
        !route.path.startsWith(prefix) ||
        !/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(route.path.slice(prefix.length))
      )
        throw new Error('Invalid lifecycle route');
      app[route.method](
        route.path,
        handler(async (actor, request, reply) => {
          reply.header('cache-control', 'private, no-store');
          const result = await route.run(actor, request.query);
          return 'error' in result ? error(reply, result.error, result.status) : result.value;
        })
      );
    }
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
          const input = request.body ?? {};
          const prepared = host.hooks?.prepare(input);
          if (prepared && 'error' in prepared) return error(reply, prepared.error, prepared.status);
          const { idempotencyKey = newEntityId() } =
            prepared ??
            z
              .strictObject({
                idempotencyKey: installSchema.shape.idempotencyKey.optional()
              })
              .parse(input);
          let installation;
          try {
            // The install click selects the current shipped revision. Keep
            // the old immutable revision, and advance its head with a CAS.
            const managedHead = host.managedService
              ? ((await options.service.listRevisions(actor))
                  .filter((row) => row.packageKey === host.supply.packageKey)
                  .sort((a, b) => b.sequence - a.sequence)[0]?.digest ?? null)
              : null;
            const revision = host.lifecycle
              ? await host.lifecycle.revision(options.service, actor)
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
              !host.lifecycle ||
              (cause instanceof StandardPluginError && cause.code === 'unauthorized')
            )
              throw cause;
            return error(
              reply,
              host.lifecycle.installFailure.error,
              host.lifecycle.installFailure.status
            );
          }
          return prepared
            ? startBuiltin(prepared, actor, reply, installation)
            : host.managedService
              ? startManagedService(host.managedService, actor, reply, installation)
              : installation;
        }
        const {
          idempotencyKey,
          targetDigest: reviewedDigest,
          upgrade
        } = z
          .object({
            idempotencyKey: installSchema.shape.idempotencyKey.optional(),
            targetDigest: pluginDigestSchema.optional(),
            upgrade: z
              .strictObject({
                installationId: z.string().min(1),
                expectedControlVersion: z.number().int().positive(),
                targetDigest: z.string(),
                replaceActive: z.literal(true).optional()
              })
              .optional()
          })
          .parse(request.body ?? {});
        if (
          reviewedDigest !== undefined &&
          (scopeKind !== 'user' ||
            actor.subjectKind !== 'user' ||
            reviewedDigest !== host.supply.digest)
        )
          return error(reply, 'package_changed', 409);
        if (upgrade) {
          const { installationId, expectedControlVersion, targetDigest } = upgrade;
          const { packageKey, digest } = host.supply;
          if (scopeKind !== 'user' || actor.subjectKind !== 'user' || targetDigest !== digest)
            return error(reply, 'package_changed', 409);
          await options.service.assertAction(actor, 'upgrade', { installationId });
          const { installation, revision, control } = await options.service.inspect(
            actor,
            installationId
          );
          if (
            installation.scopeKind !== scopeKind ||
            installation.scopeId !== actor.subjectId ||
            !isHostBundleInstallation(installation.idempotencyKey, packageKey, scopeKind) ||
            storedBuiltinPackageName(revision.packageKey) !== packageKey ||
            !revision.components.some((component) => component.kind === 'bundle-host') ||
            (revision.acquisition && revision.acquisition.channel !== 'builtin') ||
            revision.digest === digest ||
            (upgrade.replaceActive
              ? !['active', 'partially_active'].includes(installation.observedState)
              : installation.observedState !== 'installed_disabled') ||
            installation.controlVersion !== expectedControlVersion ||
            control.phase !== 'idle'
          )
            return error(reply, 'cas_conflict', 409);
          const [head] = await options.service.listRevisions(actor, packageKey);
          if (head && head.digest !== digest && head.acquisition?.channel !== 'builtin')
            return error(reply, 'package_changed', 409);
          const target = await options.service.importPackage(
            actor,
            host.supply,
            `host-update:${head?.digest ?? null}:${digest}`,
            head?.digest ?? null,
            undefined,
            { channel: 'builtin' }
          );
          const updated = await options.service.upgrade(
            actor,
            installationId,
            expectedControlVersion,
            target.packageId
          );
          options.onBuiltinInstalled?.(packageKey, updated.id);
          return updated;
        }
        const result = await initializeHostBundle(options.service, actor, host.bundle, {
          scopeKind,
          enabled: false,
          reviewBeforeEnable: reviewedDigest !== undefined,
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
      const packageKeys = await options.service.updatablePackages(actor);
      if (!packageKeys.length) return { packageKeys };
      const unavailable = await unavailablePackages(new Set(packageKeys));
      if (!unavailable.size) return { packageKeys };
      const revisions = await options.service.listRevisions(actor);
      return {
        packageKeys: packageKeys.filter((key) => {
          if (!unavailable.has(key)) return true;
          const head = revisions.find((revision) => revision.packageKey === key);
          return head && !hostUnavailable(unavailable, head);
        })
      };
    })
  );
  const installationViews = async (
    actor: StandardActor,
    request: FastifyRequest,
    installations: Awaited<ReturnType<StandardPluginService['listInstallations']>>
  ) => {
    const rows = installations.filter((row) => !catalogHidden(row.revision.packageKey));
    const inventory = (request.query as { inventory?: string }).inventory;
    const connections = await managedMcpConnections(actor, rows, options.mcpRegistry);
    const ready =
      inventory === 'mcp' &&
      rows.some((row) => row.revision.components.some((c) => c.kind === 'mcp-server'))
        ? ((await options.connectedMcp?.(actor)) ?? [])
        : [];
    const origins = inventory === 'skills' ? ((await options.skillOrigins?.(request)) ?? []) : [];

    return rows.map((row) => {
      const { installation, revision } = row;
      const managedConnection = connections.get(installation.id);
      const skillOrigin = origins.find(
        (o) => o.installationId === installation.id && o.packageId === revision.packageId
      );
      return {
        ...row,
        revision: publicPluginRevision(revision),
        ...(options.service.canRemoveLocalFiles(actor, installation, revision)
          ? { localFilesRemovable: true }
          : {}),
        ...(isStandaloneMcpInstallation(revision.packageKey, installation.idempotencyKey) &&
        !managedConnection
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
        ...(managedConnection ? { managedConnection } : {}),
        ...(skillOrigin ? { skillOrigin: skillOrigin.label } : {}),
        ...(inventory === 'mcp'
          ? {
              connectedComponentIds: connectedComponentIds(row, ready)
            }
          : {})
      };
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
      const entries = await mcpRegistry(
        actor,
        inventory
          ? {
              ...options,
              mcpRegistry: {
                ...options.mcpRegistry,
                listeners: inventory.listeners,
                discovery: [...(options.mcpRegistry?.discovery ?? []), ...inventory.listeners]
              }
            }
          : options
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
  const integrations = new Map<string, McpRegistrationProvider>();
  for (const { registrations } of options.mcpRegistry?.contributions ?? []) {
    if (!registrations) continue;
    if (integrations.has(registrations.integration))
      throw new Error('Duplicate MCP registration provider: ' + registrations.integration);
    integrations.set(registrations.integration, registrations);
  }
  app.get(
    '/api/v1/standard-plugins/mcp-registrations',
    handler(async (actor, request, reply) => {
      const { integration } = request.query as { integration?: string };
      const registrations = integration && integrations.get(integration);
      if (registrations) {
        reply.header('Cache-Control', 'private, no-store');
        const rows = await options.service.listInstallations(actor, 'mcp-server');
        return registrations.list(actor, rows);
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
      const conflict = managedMcp.find((owner) => owner.integration === input.integration);
      if (conflict && input.includeSkill) return error(reply, conflict.conflict, 409);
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
        if ('conflict' in plugin) return error(reply, plugin.conflict, 409);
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
      if (installed.scopeKind === 'user' && installed.scopeId === actor.subjectId) {
        const owner = offers.find(
          (offer) =>
            offer.supply.packageKey === revision.packageKey &&
            offer.lifecycle?.matches(revision.digest)
        );
        if (owner?.hooks) return startBuiltin(owner.hooks.prepare({}), actor, reply, installed);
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
        installations: async () =>
          installationViews(actor, request, await options.service.listInstallations(actor)),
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
