import {
  resolvePluginStdioContributions,
  type PluginStdioContribution
} from '@keeco/plugins/composition';
import type { CredentialStore } from '@keeco/credentials';
import { openSqliteAuthorizationAuditStore } from '@keeco/identity';
import { MemoryConsoleStore } from './memory-library-console-store.js';
import type { LocalActor } from './app-core.js';
import { createPluginTarget } from '@keeco/agent-runtime';
import type { ArtifactService } from '@keeco/artifacts';
import type { AppConfig } from '@keeco/config';
import { startMcpDshToolSync, type NativeRunResolver } from '@keeco/execution-plane';
import { mcpToolPrefixes } from '@keeco/plugins/composition/mcp-registry';
import {
  openSqliteStandardPluginStore,
  type StandardActor,
  type StandardPluginService
} from '@keeco/plugin-platform';
import {
  InstalledMcpOwner,
  type InstalledMcpStore,
  openSqliteInstalledMcpStore,
  openSqliteMcpInputDecisionStore,
  openSqliteMcpIntentStore,
  createMcpPluginExecutorResolver,
  createStandardStdioHost,
  mcpRuntimeCapabilityStatement
} from '@keeco/protocol-mcp';
import type { SecretsBox } from '@keeco/secrets';
import type { SqliteDatabase } from '@keeco/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { join } from 'node:path';
import type { CordisCatalogReader } from './cordis-plugin-views.js';
import { McpInputDecisionRegistry } from './mcp-admin.js';
import { StandardMcpPluginCatalog } from './standard-mcp-catalog.js';
import { StandardMcpSession } from './standard-mcp-session.js';
import { memoryHost } from '@keeco/plugins/composition/libraries/memory-host';

import { openExperienceIds } from './memory-library-experience-ids.js';
import { customMcpSupply } from './custom-mcp-connector.js';
import { MemoryStartError } from '@keeco/plugins/composition/libraries/memory-status';
import { ownedMemoryLibraryComponent } from './memory-library-tools.js';
import { localPluginOwner } from './local-plugin-owner.js';
import type { ProductDomains } from './shared-domains.js';

const ownerLeaseTtlMs = 16_000;

/** A local Run seals its default tools once. A previous owner may still be inside
 * its lease even after the initial recovery scan returned an empty catalog. */
export async function localMcpRecovery(
  owner: InstalledMcpOwner,
  store: InstalledMcpStore,
  actor: LocalActor | null
) {
  const horizon = Date.now() + ownerLeaseTtlMs;
  const until = actor
    ? await store.transact(actor.tenantId, ({ bindings }) =>
        bindings.reduce((last, binding) => {
          if (
            binding.ownerId === owner.ownerId ||
            binding.context.actor.subjectId !== actor.userId ||
            !['preparing', 'ready'].includes(binding.state) ||
            !binding.ownerLeaseUntil ||
            binding.failure !== null
          )
            return last;
          const expiry = Date.parse(binding.ownerLeaseUntil);
          return expiry <= horizon ? Math.max(last, expiry) : last;
        }, 0)
      )
    : 0;
  let complete!: () => void;
  const ready = new Promise<void>((resolve) => {
    complete = resolve;
  });
  return {
    ready,
    close: complete,
    async scan() {
      const started = Date.now();
      try {
        return await owner.resumeRecoverable();
      } finally {
        if (started >= until) complete();
      }
    }
  };
}

/** SQLite supplies durability and trusted identity; the lifecycle, MCP owner,
 * API routes, execution target and tool bridge are the shared implementations. */
export async function openLocalStandardPlugins(options: {
  product: Pick<ProductDomains, 'agentPlugins' | 'mcpAdmin' | 'memoryLibraryContent'>;
  stdioContributions?: readonly PluginStdioContribution[];
  app: FastifyInstance;
  database: SqliteDatabase;
  artifacts: ArtifactService;
  config: AppConfig;
  secrets(): Promise<SecretsBox>;
  credentials: CredentialStore | null;
  consoleOwner(): Promise<LocalActor | null>;
  authorize(actor: { tenantId: string; userId: string }): Promise<boolean>;
  resolveHttpEndpoint?: NonNullable<
    import('@keeco/protocol-mcp').InstalledMcpOptions['resolveHttpPeer']
  >;
  onCatalogChange?(): void;
  commandReady?(id: string): boolean;
  skillReady?(tenantId: string, revisionId: string): Promise<boolean>;
  runFor: NativeRunResolver;
  writeMedia?: Parameters<typeof startMcpDshToolSync>[0]['writeMedia'];
  register: Parameters<typeof startMcpDshToolSync>[0]['register'];
}) {
  const { app, database, config } = options;
  if (!config.personal) throw new Error('Personal plugin data root required');
  const store = await openSqliteInstalledMcpStore(database);
  const memoryConsole =
    memoryHost && options.credentials
      ? new MemoryConsoleStore(
          options.credentials,
          options.secrets,
          await openSqliteAuthorizationAuditStore(database)
        )
      : undefined;
  const intents = await openSqliteMcpIntentStore(database);
  const decisions = new McpInputDecisionRegistry(
    64,
    await openSqliteMcpInputDecisionStore(database)
  );
  let box = await options.secrets();
  let service: StandardPluginService | undefined;
  const requireService = () => {
    if (!service) throw new Error('Standard plugin service unavailable');
    return service;
  };
  let catalogRevision = 0;
  let sync: ReturnType<typeof startMcpDshToolSync> | undefined;
  const pluginStdio = resolvePluginStdioContributions(
    options.stdioContributions ?? [],
    config.mcp?.executables ?? []
  );
  const processHost = createStandardStdioHost({
    root: join(config.personal.dataRoot, 'plugin-runtime'),
    artifacts: options.artifacts,
    executables: {
      node: { entry: process.execPath },
      ...pluginStdio.executables,
      ...Object.fromEntries(
        (config.mcp?.executables ?? []).map((e) => [e.id, { entry: e.entry, args: e.args }])
      )
    }
  });
  // Leave time to reverify the connection before a crashed run's 30s writer lease expires.
  const renewalMs = 3_000;
  const owner = new InstalledMcpOwner({
    ownerLeaseTtlMs,
    ownerLeaseRenewMs: renewalMs,
    limits: { closeTimeoutMs: 5_000 },
    holdSession: pluginStdio.holdSession,
    store,
    intents,
    artifacts: options.artifacts,
    secrets: {
      encrypt: (...args) => box.encrypt(...args),
      decrypt: (...args) => box.decrypt(...args)
    },
    platform: {
      inspect: (...args) => requireService().inspect(...args),
      authorizeComponent: (...args) => requireService().authorizeComponent(...args)
    },
    policy: {
      activationPrincipal: async (context) => ({
        tenantId: context.actor.tenantId,
        workspaceId: config.runtime.workspaceId,
        subjectId: context.actor.subjectId,
        subjectKind: context.actor.subjectKind,
        source: 'trusted-local'
      }),
      authorize: async ({ principal }) => {
        if (
          principal.subjectKind !== 'user' ||
          principal.workspaceId !== config.runtime.workspaceId ||
          !(await options.authorize({ tenantId: principal.tenantId, userId: principal.subjectId }))
        )
          return false;
        box = await options.secrets();
        return true;
      }
    },
    decisions,
    host: processHost,
    ...(options.resolveHttpEndpoint ? { resolveHttpPeer: options.resolveHttpEndpoint } : {}),
    standardStdio: processHost,
    onCatalogChange: () => {
      catalogRevision++;
      options.onCatalogChange?.();
      sync?.resync();
    },
    onOwnerDiagnostic: (event) =>
      app.log.warn({ bindingId: event.bindingId, name: event.name }, 'MCP owner diagnostic')
  });
  const target = createPluginTarget([], 'standard-mcp', [createMcpPluginExecutorResolver(owner)]);
  const catalog = new StandardMcpPluginCatalog({
    standard: await openSqliteStandardPluginStore(database, (tenantId) =>
      localPluginOwner(database, tenantId)
    ),
    installed: store,
    isOwnedReady: (id) => owner.isOwnedReady(id)
  });
  let recoveryTimer: ReturnType<typeof setInterval> | undefined;
  let recovering: Promise<void> | undefined;
  let recovery: Awaited<ReturnType<typeof localMcpRecovery>> | undefined;
  const recover = async () => {
    const { failed } = await recovery!.scan();
    for (const { id, code } of failed)
      app.log.warn({ bindingId: id, code }, 'MCP connection recovery failed');
  };
  app.addHook('onClose', async () => {
    clearInterval(recoveryTimer);
    recovery?.close();
    await recovering;
    sync?.stop();
    try {
      await owner.close();
    } finally {
      await decisions.close();
    }
  });
  let session: StandardMcpSession | undefined;
  const memoryServices = () => {
    if (!memoryHost) throw new MemoryStartError('host_unavailable', 'environment');
    return memoryHost;
  };
  const memoryApproval = (actor: StandardActor, id: string, digest: string) =>
    store.transact(actor.tenantId, (state) => {
      const grant = state.approvals.find(
        (row) =>
          row.installationId === id &&
          row.componentId === memoryServices().managedMemory.componentId &&
          row.principal.subjectId === actor.subjectId &&
          row.principal.subjectKind === actor.subjectKind &&
          row.principal.workspaceId === config.runtime.workspaceId &&
          row.packageDigest === digest
      );
      return grant && { status: grant.status, url: grant.url, revision: grant.revision };
    });
  const principalOf = (actor: StandardActor) => ({
    ...actor,
    workspaceId: config.runtime.workspaceId,
    source: 'trusted-local' as const
  });
  async function hostedMemoryReady(actor: StandardActor, id: string) {
    const live = (await owner.availableComponents(principalOf(actor), id)).find(
      (row) =>
        row.installationId === id && row.componentId === memoryServices().managedMemory.componentId
    );
    return (
      !!live &&
      memoryServices().libraryAccess(new Set(live.tools.map((tool) => tool.name))).sections
        .length === 5
    );
  }
  async function disableHostedMemory(actor: StandardActor, id: string) {
    memoryServices();
    const standard = requireService();
    let { installation } = await standard.inspect(actor, id);
    if (installation.observedState === 'failed')
      installation = await standard.recover(actor, id, installation.controlVersion);
    if (['active', 'partially_active'].includes(installation.observedState))
      installation = await standard.disable(actor, id, installation.controlVersion);
    return installation;
  }
  return {
    hostedMemoryReady,
    disableHostedMemory,
    async installHostedMemory(actor: StandardActor) {
      const standard = requireService();
      const { supply, packageKey } = customMcpSupply(
        actor,
        memoryServices().managedMemory.registration
      );
      const revision = await standard.importPackage(
        actor,
        supply,
        packageKey + ':import',
        null,
        undefined,
        { channel: 'builtin' }
      );
      const installation = await standard.install(actor, {
        packageId: revision.packageId,
        idempotencyKey: packageKey + ':install',
        scopeKind: 'user',
        scopeId: actor.subjectId
      });
      return installation.id;
    },
    /** Approves the loopback peer of the host-owned engine. The installation stays disabled. */
    async approveHostedMemory(actor: StandardActor, id: string, url: string, token: string) {
      const standard = requireService();
      await disableHostedMemory(actor, id);
      const { revision } = await standard.inspect(actor, id);
      const grant = await memoryApproval(actor, id, revision.digest);
      await owner.approve({
        principal: principalOf(actor),
        installationId: id,
        componentId: memoryServices().managedMemory.componentId,
        packageDigest: revision.digest,
        expectedRevision: grant?.revision ?? null,
        profile: 'auto',
        url,
        addresses: ['127.0.0.1'],
        allowPrivateNetwork: true,
        headers: { Authorization: 'Bearer ' + token }
      });
    },
    async enableHostedMemory(actor: StandardActor, id: string) {
      const standard = requireService();
      const current = await disableHostedMemory(actor, id);
      await standard.enable(actor, id, current.controlVersion);
      if (!(await hostedMemoryReady(actor, id)))
        throw new MemoryStartError('catalog_incomplete', 'enable');
    },
    get catalogRevision() {
      return catalogRevision;
    },
    owner,
    async existingMemoryClient(actor: StandardActor, coreId: string, url: string) {
      const rows = await requireService().listInstallations(actor, 'mcp-server');
      const candidates = rows.filter((row) => {
        const config = ownedMemoryLibraryComponent(actor, row)?.descriptor.config;
        return (
          row.installation.id === coreId ||
          (config && typeof config === 'object' && 'url' in config && config.url === url)
        );
      });
      return store.transact(actor.tenantId, (state) => {
        const bound = candidates.filter(({ installation, revision }) =>
          state.approvals.some(
            (approval) =>
              approval.installationId === installation.id &&
              approval.componentId === memoryServices().managedMemory.componentId &&
              approval.packageDigest === revision.digest &&
              approval.principal.subjectKind === actor.subjectKind &&
              approval.principal.subjectId === actor.subjectId &&
              approval.principal.workspaceId === config.runtime.workspaceId &&
              (installation.id === coreId || approval.url === url)
          )
        );
        if (bound.some((row) => row.installation.id === coreId)) return coreId;
        const legacy = bound[0] ?? candidates.find((row) => row.installation.id !== coreId);
        return legacy?.installation.id ?? coreId;
      });
    },
    async memoryConnectionIssue(actor: StandardActor, id: string, url: string) {
      const { installation, revision } = await requireService().inspect(actor, id);
      const grant = await memoryApproval(actor, id, revision.digest);
      if (!grant) return undefined;
      if (grant.status !== 'approved' || grant.url !== url) return 'authorization' as const;
      return installation.desiredState === 'enabled' || installation.observedState === 'failed'
        ? ('connection' as const)
        : undefined;
    },
    async connectMemory(
      actor: StandardActor,
      id: string,
      url: string,
      consent: boolean,
      _protocolVersion?: string
    ) {
      const standard = requireService();
      const componentId = memoryServices().managedMemory.componentId;
      const snapshot = await standard.inspect(actor, id);
      const principal = {
        ...actor,
        workspaceId: config.runtime.workspaceId,
        source: 'trusted-local' as const
      };
      const grant = await memoryApproval(actor, id, snapshot.revision.digest);
      if (!grant && consent) {
        const address = new URL(url).hostname.replace(/^\[|\]$/g, '');
        await owner.approve({
          principal,
          installationId: id,
          componentId,
          packageDigest: snapshot.revision.digest,
          // A discovery result is evidence about the peer, not an operator's version pin.
          profile: 'auto',
          expectedRevision: null,
          url,
          addresses: [address],
          allowPrivateNetwork: true,
          headers: {}
        });
      } else if (grant?.status !== 'approved' || grant.url !== url) return;
      const bound = await owner.availableComponents(principal);
      if (bound.some((row) => row.installationId === id && row.componentId === componentId)) return;
      let current = snapshot.installation;
      if (current.observedState === 'failed')
        current = await standard.recover(actor, id, current.controlVersion);
      if (['active', 'partially_active'].includes(current.observedState))
        current = await standard.disable(actor, id, current.controlVersion);
      if (current.observedState === 'installed_disabled')
        await standard.enable(actor, id, current.controlVersion);
    },
    // Expose operator-registered names only. Plugin-owned executables are
    // reached through their declared offers and installation grants.
    // Paths, default arguments and the internal Node host for bundled package
    // scripts stay in this process.
    customMcpPrograms: [
      ...new Set([...(config.mcp?.executables ?? []).map((row) => row.id)])
    ].filter((name) => name !== '.' && name !== '..' && !/[\s\\/:]/u.test(name)),
    store,
    intents,
    target,
    catalog,
    get session() {
      return session;
    },
    setService(current: StandardPluginService) {
      service = current;
      session = new StandardMcpSession(
        current,
        owner,
        store,
        target,
        config.runtime.workspaceId,
        memoryConsole,
        () => recovery?.ready
      );
    },
    async mount(cordisCatalog: CordisCatalogReader) {
      const standard = requireService();
      const resolveActor = (request: FastifyRequest) => request.localActor ?? null;
      options.product.agentPlugins({
        catalog,
        cordis: cordisCatalog,
        authorize: (actor) => options.authorize(actor),
        resolveActor: async (request) => {
          const actor = resolveActor(request);
          if (!actor || !(await options.authorize(actor)))
            throw Object.assign(new Error('authentication_required'), { statusCode: 401 });
          return { ...actor, admin: false };
        }
      });
      if (memoryHost && session)
        options.product.memoryLibraryContent(
          session,
          async (request) => {
            const actor = resolveActor(request);
            return actor && (await options.authorize(actor))
              ? { tenantId: actor.tenantId, subjectId: actor.userId, subjectKind: 'user' }
              : null;
          },
          'trusted-local',
          await openExperienceIds(database),
          async (request, actor) => {
            const authenticated = request.localActor;
            const current = await options.consoleOwner();
            return current &&
              authenticated?.ownerId === current.ownerId &&
              actor.tenantId === current.tenantId &&
              actor.subjectId === current.userId
              ? current.ownerId
              : null;
          }
        );
      options.product.mcpAdmin({
        owner,
        store,
        decisions,
        workspaceId: config.runtime.workspaceId,
        resolveActor,
        hasPermission: (actor) => options.authorize(actor),
        capabilities: mcpRuntimeCapabilityStatement
      });
      sync = startMcpDshToolSync({
        toolPrefixes: mcpToolPrefixes,
        ...(options.writeMedia ? { writeMedia: options.writeMedia } : {}),
        owner,
        runFor: options.runFor,
        register: options.register,
        onError: (error) => app.log.warn({ err: error }, 'MCP tool projection refresh failed')
      });
      recovery = await localMcpRecovery(owner, store, await options.consoleOwner());
      await recover();
      await standard.reconcileTransitions();
      // Startup may precede the previous owner's lease expiry. Never take over a live lease.
      recoveryTimer = setInterval(() => {
        recovering ??= recover()
          .catch((err: unknown) => app.log.warn({ err }, 'MCP recovery scan failed'))
          .finally(() => {
            recovering = undefined;
          });
      }, renewalMs);
      recoveryTimer.unref();
    }
  };
}
