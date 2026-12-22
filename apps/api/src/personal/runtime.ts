import { mountDesktopSystemPlugins } from '../desktop-system-plugins.js';
import { ownerItemSessionOwnedTools } from '../owner-item-tools.js';
import { openSqliteEgressAuditStore } from '@keeco/connections';
import { Inject } from '@keeco/cordis';
import { openSqliteAuthorizationAuditStore } from '@keeco/identity';
import {
  openSqliteVideoJobStore,
  configuredProxyForUrl,
  createModelProviderFetch
} from '@keeco/model-gateway';
import { ExternalContentScanner } from '@keeco/plugin-platform/resources';
import { authMethodRegistration, externalSkillPackageAccess } from '@keeco/plugins/composition';
import {
  createEnterpriseLinkPlugin,
  createLocalDeviceLinkPlugin
} from '@keeco/plugins/starmap/host';
import { createStarmapPlugin, starmapPackage, starmapProjection } from '@keeco/plugins/starmap';
import { migrateLocalConnectorCredentials } from '../local-connector-migration.js';
import { createLocalGoalCalendarObserver } from '../local-goal-calendar.js';
import { requestPrincipal, type StoredHost } from '../host.js';
import { managementRequestContext } from '../management-credentials.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { externalArtifactCipher } from '../plugin-resource-external.js';
import { createRemoteConnectionTargets } from '../remote-connection-targets.js';
import { mountSystemOne, openRuntimePluginControls } from '../runtime-plugin-management.js';
import {
  ArtifactService,
  FsBlobStore,
  MaterialTransfer,
  openSqliteArtifactMetaStore,
  openSqliteArtifactReferenceIndex,
  type ArtifactReferenceRetainer
} from '@keeco/artifacts';
import type { LocalRuntimeStatus } from '@keeco/contracts';
import {
  CapabilityPermissions,
  NativeAgentTools,
  SessionResourceArtifactRetainer,
  SqliteCapabilityPermissionStorage,
  applicationDomain,
  applicationPolicyCapability,
  callDecisionFrom,
  createRunToolApprovalPolicy,
  sessionOwnershipPolicy
} from '@keeco/execution-plane';
import {
  openSqliteAccountConnections,
  openSqliteAuthorityCeilingSource,
  openSqliteDeviceTrustStore,
  openSqliteHandoffGovernance,
  openSqliteMaterialPolicy,
  openSqlitePeerTrustStore,
  createAuthorizationPortPlugin,
  newSessionToken,
  verifyPersistentIdentityCapability
} from '@keeco/identity';
import {
  createSessionPersistencePlugin,
  exclusiveFileSessionPersistence,
  sqlitePluginArtifactRetainer
} from '@keeco/plugin-platform';
import { openSqliteCompositionPublicationStore } from '@keeco/plugins';
import {
  openSqliteConnectionCoreStore,
  migrateSqliteProviderAppOwners,
  connectionsProjection,
  createCliAuthMethod,
  createConnectionsPlugin,
  createDeviceCodeAuthMethod,
  createDeviceDiscoveryPlugin,
  createEgressPlugin,
  createHostFactsPlugin,
  createHostNetworkPlugin,
  createHttpRemoteConnectionIndex,
  createHttpRemoteInvokeChannel,
  createMcpAuthMethod,
  createMdnsDeviceDiscoveryDriver,
  createOAuthPkceAuthMethod,
  createPeerAdvertisement,
  createSecretInputAuthMethod,
  personalHostFacts
} from '@keeco/plugins/connections';
import { SqlCredentialStore, createCredentialsPlugin } from '@keeco/credentials';
import { applyCredentialsSchema } from '@keeco/local-schema';
import {
  openSqliteAccountClaimStore,
  openSqliteHandoffStore,
  openSqliteSessionResourceStore,
  openSqliteSyncStateStore,
  buildSyncDomains,
  createSyncRuntime,
  sqliteTimeParam
} from '@keeco/session';
import { applyPersonalDiskWriteReservation } from '@keeco/storage/local';
import { sqliteEngine } from '@keeco/storage/driver';
import type { FastifyRequest } from 'fastify';
import { AsyncLocalStorage } from 'node:async_hooks';
import { hostname } from 'node:os';
import { type LocalActor } from '../app-core.js';
import { LocalConnectedModels } from '../local-connected-models.js';
import { configureLocalModelTransport } from '../local-data-models.js';
import { createLocalGraphPort } from '../local-graph.js';
import { LocalMaintenanceSweep, pinLegacyOwnerDatabase } from '../local-maintenance.js';
import { officeUseAuthorizer } from '@keeco/plugins/documents';
import { createLocalPlatformRuntime } from '../runtime.js';
import { SessionCommandPlugins } from '../session-command-plugins.js';
import { createLocalActorResolver, localCapabilities } from '../local-entry.js';
import type { BootScope } from './boot.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  sessionDocuments: import('@keeco/document').SqliteDocumentStore | undefined;
  localTools: NativeAgentTools | undefined;
  managementAuthority: import('@keeco/identity').LocalOwnerManagementAuthority | undefined;
};

/** @internal */
export async function composeRuntime(d: BootScope) {
  const {
    actorResolution,
    capacity,
    catalogAccounts,
    catalogServices,
    config,
    desktopAgents,
    hostInstallationId,
    layout,
    modelTarget,
    options,
    outboundSealer,
    sandbox,
    secrets,
    secretsBootState,
    submissionResolver,
    submissionWake,
    workspacePlugins
  } = d;
  const later = d as unknown as Later;
  const nativeComputer =
    options.admissionRuns && options.hostProfile !== 'mobile'
      ? await options.hostKey?.nativeComputer?.()
      : null;
  const permissionPolicy: import('@keeco/harness/runtime/tools').ToolDecisionPolicy = {
    async decide(facts) {
      const owner = await d.memoizedOwner();
      if (!owner) throw new PluginUnavailableError();
      const actor = {
        tenantId: owner.tenantId,
        subjectKind: 'user' as const,
        subjectId: owner.userId
      };
      const binding = await d.permissionPlugin.resolve(actor);
      const policy = runtime.context.get('permissionControl');
      if (!binding || !policy) throw new PluginUnavailableError();
      const decision = await policy.decide(facts);
      await d.permissionPlugin.assert(actor, binding);
      return decision;
    }
  };
  const runtime = await createLocalPlatformRuntime({
    patches: config.composition.api.filter((entry) => entry.id === 'keeco-websearch'),
    workspaceEntries: [
      ...(nativeComputer ? [{ id: 'keeco-computer', name: '@keeco/plugins/computer-use' }] : []),
      ...workspacePlugins.map(({ id, name }) => ({ id, name })),
      ...desktopAgents.map(({ entry }) => ({ ...entry, disabled: true }))
    ],
    sqliteFilename: layout.databaseFile,
    beforeDatabaseMigrations: async (db) => {
      await pinLegacyOwnerDatabase(db, layout.backupsDir);
      db.beginInitialSchema();
      // EC-08 wiring (feat/disk-policy): set the preflight's write reservation
      // after the boot's own schema writes — the reservation admits mutating
      // batches against free space, and the boot's own writes must never be
      // gated by it. warn/critical reserve min(256 MiB, ⌊free/4⌋); ok stays
      // 0/disabled.
      applyPersonalDiskWriteReservation(db, capacity);
    },
    localOwner: {
      sessionTtlMs: config.identity.sessionTtlMs,
      deviceName: hostname(),
      sealer: outboundSealer
    },
    monitorCapacity: config.monitor.capacity,
    ownerId: 'local',
    // A03's catalog/revision stores are mounted now (data layer ready); their
    // HTTP routes join with the A2 slice — reported honestly below.
    modelCatalog: true,
    catalogAccounts,
    ...(options.admissionRuns === true
      ? {
          admissionRuns: true,
          approvalPolicy: {
            decide: async (input) => {
              const runs = runtime.context.personalLocalRuns;
              if (!runs || !d.localPermissions || !later.sessionDocuments)
                return {
                  kind: 'deny',
                  code: 'AUTHORIZATION_UNAVAILABLE',
                  reason: 'tool_authorization_unavailable'
                } as const;
              return callDecisionFrom(
                createRunToolApprovalPolicy(
                  runs.store,
                  sessionOwnershipPolicy({
                    runs: runs.store,
                    officeUse: officeUseAuthorizer(sqliteEngine(database)),
                    sessionOwnedTools: () => [
                      ...(d.localAuthoring?.sessionOwnedTools() ?? []),
                      ...ownerItemSessionOwnedTools
                    ]
                  }),
                  d.localPermissions,
                  permissionPolicy
                )
              ).decide(input);
            }
          },
          toolTargets: () => [
            sandbox.target,
            ...(later.localTools ? [later.localTools] : []),
            ...(d.localConnectorTarget ? [d.localConnectorTarget] : []),
            ...(d.localData ? [d.localData.target] : []),
            ...(d.localMcp ? [d.localMcp.target] : []),
            ...(d.localBundles ? [d.localBundles.target] : [])
          ],
          harnessExecution: secrets !== null,
          delegationPrincipal: async () => {
            const actor = await actorResolution.resolve();
            const owner = await owners.current();
            return actor &&
              owner &&
              actor.userId === owner.userId &&
              actor.tenantId === owner.tenantId
              ? {
                  localOwnerAuthentication: {
                    kind: 'local-owner' as const,
                    ownerId: owner.ownerId,
                    deviceId: owner.deviceId,
                    proof: {
                      kind: 'loopback' as const,
                      channel: 'trusted-host' as const,
                      verifiedAt: new Date().toISOString()
                    }
                  },
                  tenantId: actor.tenantId,
                  workspaceId: config.runtime.workspaceId,
                  subject: { kind: 'user' as const, id: actor.userId },
                  source: 'trusted-local' as const,
                  delegatedBy: null
                }
              : null;
          },
          runScope: async () => {
            const actor = await actorResolution.resolve();
            if (!actor) return null;
            return { tenantId: actor.tenantId, workspaceId: config.runtime.workspaceId };
          },
          ...(modelTarget === undefined ? {} : { modelTarget }),
          ...(submissionResolver === undefined ? {} : { submissionResolver }),
          graph: () =>
            d.localWorkflows?.graph ??
            (d.localAgents
              ? createLocalGraphPort({
                  db: database,
                  platform: d.localAgents.store,
                  sandbox,
                  pins: d.localAgents.pins,
                  debug: d.localAgents.debug,
                  sessionComposition: d.localGraphCompositions,
                  runs: () => runtime.context.personalLocalRuns?.agent() ?? Promise.resolve(null)
                })
              : null),
          onSubmitted: (runId: string) => submissionWake.wake?.(runId),
          onDispatchSettled: () => submissionWake.settled?.()
        }
      : {})
  });
  Object.defineProperty(d, 'runtime', {
    value: runtime,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const commandPlugins = new SessionCommandPlugins(
    runtime.context,
    (id) =>
      d.pluginPlatform?.hostBundles?.lifetime('@keeco/plugins/permission-control', id).active ===
      true
  );
  const database = runtime.context.sqliteDatabase;
  Object.defineProperty(d, 'database', {
    value: database,
    enumerable: true,
    configurable: true,
    writable: true
  });
  // Desktop hosts delegate public HTTPS routing to the OS proxy through the
  // private control channel. A headless/CLI/container personal host has no such
  // channel, so fall back to the operator's configured outbound proxy instead of
  // failing every public model call with a direct connection. The proxy comes
  // from validated YAML (personal.proxy), never ambient environment variables.
  const personalProxy = config.personal?.proxy;
  const localProviderFetch = createModelProviderFetch({
    allowPrivate: true,
    reuseModelTransport: options.reuseModelTransport === true,
    ...(options.hostKey?.resolveSystemProxy
      ? {
          systemProxy: async (url: string) =>
            (await options.hostKey!.resolveSystemProxy!(url)).proxyUrl,
          systemProxyGeneration: () => options.hostKey!.systemProxyGeneration ?? 0
        }
      : personalProxy
        ? {
            fallbackProxy: (url: string) =>
              configuredProxyForUrl(url, {
                proxyUrl: personalProxy.url,
                noProxy: personalProxy.noProxy
              })
          }
        : {})
  });
  configureLocalModelTransport(database, localProviderFetch);
  database.beforeClose(async () => localProviderFetch.close());
  const ownerSettings = await SqliteCapabilityPermissionStorage.openOwnerSettings(database);
  const businessPermissions: Pick<CapabilityPermissions, 'withApplicationPolicy'> = {
    async withApplicationPolicy(source, capability, task) {
      if (d.localPermissions)
        return d.localPermissions.withApplicationPolicy(source, capability, task);
      const owner = await owners.current();
      const domain = applicationDomain(capability);
      if (!owner || !domain) throw new PluginUnavailableError();
      return ownerSettings.withApplicationPolicy(
        source,
        {
          ownerId: owner.ownerId,
          itemId:
            domain === 'files' ? owner.ownerId : hostInstallationId(`@keeco/plugins/${domain}`)
        },
        applicationPolicyCapability(capability),
        task
      );
    }
  };
  const runtimePluginControls = await openRuntimePluginControls(
    { sqlite: database },
    config.runtime.workspaceId
  );
  await mountSystemOne(runtime, runtimePluginControls);
  // S23 backup sweep (A01 composition, 2026-10-18): verified same-disk
  // snapshots of THIS owner database into `<dataRoot>/backups/`, with a
  // bounded retention set and a measured recovery point. A restart scans the
  // existing pairs BEFORE it produces a new one, so the reported point is the
  // real file time rather than "just backed up". Boot never blocks on it and
  // a failing backup domain never aborts local use (H25): the pass is
  // detached and its typed failure shows up in the capability row and
  // `maintenance.lastError`. The manual trigger for S23 lives on the returned
  // object (`maintenance.sweepNow()`), not on a CLI flag.
  const maintenance = new LocalMaintenanceSweep({
    database,
    backupsDir: layout.backupsDir,
    ...(options.hostKey?.deferHeavyMaintenance
      ? { deferHeavyWork: () => options.hostKey!.deferHeavyMaintenance!() }
      : {}),
    onError: (error) => {
      const code =
        error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string'
          ? String((error as Error & { code?: unknown }).code)
          : error instanceof Error
            ? error.message
            : String(error);
      console.warn(`[personal-local] backup sweep failed: ${code}`);
    }
  });
  await maintenance.start();
  const sessions = runtime.context.personalLocalSessions;
  catalogServices.get = () => runtime.context.personalLocalModelCatalog ?? null;
  // F01 (§28.2), the SQLite twin of app.ts's pool-gated attach: the
  // production session-persistence backend goes on the bootstrap BEFORE the
  // first generation can mount (useSessionPersistence refuses after one
  // exists, by design) — this host mounts none yet, so the window is exactly
  // the designed one, and the day the composition slice mounts a default
  // generation its bridged sessions persist through the same owner database.
  // Attached unconditionally: the SQLite owner always exists here, and with
  // no generation the plugin is simply dormant (A1 hosts included).
  runtime.harness.useSessionPersistence(
    createSessionPersistencePlugin(exclusiveFileSessionPersistence(database))
  );

  // EC-03a startup gate (A02 persistent-capability): ask the identity
  // authority whether it can actually own its domain on this owner —
  // migrations current + one transactional write/read probe — before any
  // serving surface exists. The check itself never throws; this entry
  // aborts boot on a !ok result instead of serving without identity.
  const identityCapability = await verifyPersistentIdentityCapability(database);
  if (!identityCapability.ok)
    throw new Error(identityCapability.detail ?? identityCapability.reason);

  const owners = runtime.context.device;
  Object.defineProperty(d, 'owners', {
    value: owners,
    enumerable: true,
    configurable: true,
    writable: true
  });
  try {
    await owners.ensure();
  } catch (error) {
    await maintenance.stop();
    await runtime.close();
    throw error;
  }
  await openSqliteAccountConnections(database, outboundSealer).ready();

  const meta = await openSqliteArtifactMetaStore(database);
  const references = await openSqliteArtifactReferenceIndex(database);
  // Byte retention consults BOTH sources (A03 §3 wiring): the reference
  // index's pins AND live session-resource links — either one keeps bytes
  // alive through a GC/reconcile pass. The retainer is structural, so the
  // OR composition stays a plain object, no second index.
  const sessionResources = await openSqliteSessionResourceStore(database);
  const sessionRetainer = new SessionResourceArtifactRetainer(sessionResources);
  const videoJobs = await openSqliteVideoJobStore(database, (fact) => meta.publicationOwners(fact));
  let localVideoGateway: import('@keeco/model-gateway').VideoGateway | undefined;
  const artifactRetainer: ArtifactReferenceRetainer = {
    retained: async (fact) =>
      (await videoJobs.retained(fact)) ||
      (await sqlitePluginArtifactRetainer(database).retained(fact)) ||
      (await runtime.context.pluginResources.externalStore.retained(fact)) ||
      (await references.retained(fact)) ||
      (await sessionRetainer.retained(fact)) ||
      (await d.dataRetainer?.retained(fact)) === true
  };
  const artifacts = new ArtifactService(
    meta,
    new FsBlobStore(layout.objectsDir),
    undefined,
    undefined,
    artifactRetainer
  );
  // Crash residue from an interrupted upload blocks its idempotent key on this
  // host (no periodic GC tick here). Heal at boot: verifying rows whose bytes
  // are present publish, the rest retire, and put() reclaims what is provably
  // stalled for the same writer retrying identical content.
  void artifacts
    .reconcile({ limit: 500, preserveMissingPublishedBytes: true })
    .then(
      (report) => {
        if (report.promoted || report.failed)
          console.warn(
            `[personal-local] artifact recovery at boot: promoted=${report.promoted} retired=${report.failed}`
          );
      },
      () => undefined
    )
    .then(() => artifacts.collectGarbage({ limit: 500 }).catch(() => undefined));
  runtime.context.pluginResources.attachExternalPublication(
    artifacts,
    config.appStoreScanner ? new ExternalContentScanner(config.appStoreScanner) : undefined,
    {
      ...(secrets ? { cipher: externalArtifactCipher(secrets) } : {}),
      authorize: async (owner, proof) => {
        if (!proof || typeof proof !== 'object' || owner.kind !== 'local-owner') return false;
        const source = proof as { kind?: string; ownerId?: string };
        return (
          source.kind === 'local-owner' &&
          source.ownerId === owner.id &&
          (await owners.ensure()).ownerId === owner.id &&
          (await secrets?.state()) === 'available'
        );
      }
    }
  );
  // EC-05a composition root (§9.1): policy over the identity owner, bytes and
  // retention over the artifact owner — one MaterialTransfer, no second sink.
  const materialPolicy = await openSqliteMaterialPolicy(database);
  const materials = new MaterialTransfer(artifacts, references, materialPolicy);

  const publications = await openSqliteCompositionPublicationStore(database);

  // EC-05 assembly (interfaces.md §9.1, A01 is the sole compositor): the
  // durable sync state, the handoff records and the claim plans each own
  // exactly their registered migration domain; domains read business rows
  // only through the injected dialect-agnostic query fn. document/memory are
  // not mounted on this host, so they are NOT registered — pulling them is an
  // explicit error, never a silent empty stream. `createSyncRuntime` (A03)
  // wraps the SAME stores into the service + read-only status viewer; the
  // page/ack engine is a second stateless instance over the same state store
  // (§9.2): every durable fact stays single-writer in SyncStateStore.
  const syncState = await openSqliteSyncStateStore(database);
  const handoffs = await openSqliteHandoffStore(database);
  const claims = await openSqliteAccountClaimStore(database);
  const sqlitePlaceholder = (): string => '?';
  const syncQuery = async (sql: string, params: readonly (string | number | null)[]) =>
    (await database.query(sql, [...params])).rows;
  // S16 lagging window, desktop proof (A03 §8 premise 2 wiring): this host
  // has ONE synchronous SQLite writer, so commit-to-stamp distance is 0, and
  // the in-process Date.now — the same clock the desktop stores stamp with —
  // is the authority (openSqliteSyncRuntime's documented default, stated here
  // because this entry wires its domains directly). Kinds name exactly the
  // three domains this host serves; memory stays unregistered (no
  // visibleScopes authority), so pulling it is an explicit refusal.
  const domains = buildSyncDomains({
    query: syncQuery,
    placeholder: sqlitePlaceholder,
    kinds: ['session', 'artifact', 'model-config'],
    ...(options.syncSelection === undefined ? {} : { selection: options.syncSelection }),
    clock: () => Promise.resolve(Date.now()),
    maxTransactionDurationMs: 0,
    timeParam: sqliteTimeParam
  });
  // A02's identity governance now guards every handoff ACTIVATION on this
  // host (EC-05c: personal tenants may move their own authority; organization
  // tenants are refused `enterprise_authority`; unknown/suspended fail
  // closed) — re-verified per activation, never cached.
  const handoffGovernance = await openSqliteHandoffGovernance(database);
  const syncRuntime = createSyncRuntime({
    state: syncState,
    handoff: handoffs,
    domains,
    governance: handoffGovernance
  });

  const status = (): LocalRuntimeStatus => ({
    mode: 'personal-local',
    stage: options.admissionRuns && modelTarget ? 'execution' : 'data',
    capabilities: localCapabilities(
      options.admissionRuns === true,
      secretsBootState,
      modelTarget !== undefined,
      maintenance.capability()
    ),
    maintenance: maintenance.facts()
  });

  // B-batch connection transport (§9.3): pairing invitations, device
  // credential rotation/status, connection leases and account merges all run
  // on the identity owner database. The ports are the sole trust authority —
  // the token reader only PRESENTS what the caller brought (Authorization
  // header first, the local session cookie second); it never validates.
  //
  // P1 repair (2026-10-18): outbound enrollments are sealed at rest by the
  // SAME host keyring `secrets` resolved above (A02's frozen
  // OutboundCredentialSealer port). A host without a vault passes no sealer
  // and the outbound write/read faces refuse honestly with
  // OUTBOUND_SECRETS_UNAVAILABLE — there is deliberately no plaintext or
  // dev-key fallback; only the endpoint facts stay readable.
  const deviceTrust = await openSqliteDeviceTrustStore(database, {
    ...(outboundSealer === undefined ? {} : { outboundSealer })
  });
  const connectedModels = new LocalConnectedModels({
    links: openSqliteAccountConnections(database, outboundSealer),
    credentials: deviceTrust,
    actor: () => actorResolution.resolve(),
    ...(options.outboundEnrollment?.fetchImpl
      ? { fetchImpl: options.outboundEnrollment.fetchImpl }
      : {})
  });
  Object.defineProperty(d, 'connectedModels', {
    value: connectedModels,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const resolveActor = createLocalActorResolver(database);
  // The owner is the only actor and holds every permission on their own, personal workspace.
  const host: StoredHost & { actor(request: FastifyRequest): LocalActor | null } = {
    engine: sqliteEngine(database),
    workspaceId: config.runtime.workspaceId,
    actor: (request) => request.localActor ?? null,
    principal: requestPrincipal,
    permits: async (actor) => {
      const current = await resolveActor();
      return current?.tenantId === actor.tenantId && current.userId === actor.userId;
    },
    // Management authority is the request's management credential, never ownership alone.
    manager: () => managementRequestContext.getStore()?.scope ?? null,
    manages: async (actor, permission) => {
      const scope = managementRequestContext.getStore()?.scope;
      return (
        !!scope &&
        scope.userId === actor.userId &&
        scope.tenantId === actor.tenantId &&
        !!later.managementAuthority &&
        (await later.managementAuthority.permits(scope, permission))
      );
    },
    personalWorkspace: async () => true
  };
  actorResolution.resolve = resolveActor;
  const externalSkillPackages = externalSkillPackageAccess(
    runtime.context.pluginResources.catalog,
    runtime.context.pluginResources.externalPublication!.source,
    async () => {
      const actor = await resolveActor();
      return actor
        ? {
            owner: { kind: 'local-owner', id: actor.ownerId },
            scope: { tenantId: actor.tenantId, userId: actor.userId }
          }
        : null;
    }
  );
  const authorityCeilingSource = await openSqliteAuthorityCeilingSource(database);
  const localExecutionPrincipal = async (actor: { tenantId: string; userId: string }) => {
    const owner = await owners.current();
    if (!owner || owner.tenantId !== actor.tenantId || owner.userId !== actor.userId)
      throw new Error('local_owner_required');
    const ceiling = await authorityCeilingSource.ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: config.runtime.workspaceId
    });
    if (!ceiling.ok || !ceiling.facts.localOwnerAuthentication)
      throw new Error('local_owner_required');
    return {
      tenantId: actor.tenantId,
      workspaceId: config.runtime.workspaceId,
      subject: { kind: 'user' as const, id: actor.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: ceiling.facts.localOwnerAuthentication
    };
  };
  const observeCalendar =
    options.hostProfile !== 'mobile'
      ? createLocalGoalCalendarObserver({
          database,
          principal: localExecutionPrincipal,
          todos: () => runtime.context.personalTodos,
          agenda: () => runtime.context.meetingAgenda
        })
      : undefined;
  // Owner facts a credential write depended on must still hold where it commits.
  const credentialOwnerChecks = new AsyncLocalStorage<
    Map<string, import('@keeco/storage').GuardStatement>
  >();
  const requireOwnerAtCommit = (sql: string, params: string[]) =>
    credentialOwnerChecks
      .getStore()
      ?.set(JSON.stringify([sql, params]), { sql, params, expectRows: 1 });
  if (secrets) await applyCredentialsSchema(database);
  const credentialStore = secrets
    ? new SqlCredentialStore(sqliteEngine(database), () => secrets.box(), {
        collect: (work) => credentialOwnerChecks.run(new Map(), work),
        collected: () => [...(credentialOwnerChecks.getStore()?.values() ?? [])]
      })
    : null;
  const legacyConnectionOwners = new Map(
    (await database.query('SELECT account_id,owner_id FROM host_owner_legacy_accounts')).rows.map(
      (row) => [String(row.account_id), String(row.owner_id)]
    )
  );
  if (credentialStore)
    await migrateLocalConnectorCredentials(
      database,
      credentialStore,
      (await owners.current())!.ownerId,
      legacyConnectionOwners
    );
  if (credentialStore)
    await runtime.composition.mount({
      name: '@keeco/credentials',
      plugin: createCredentialsPlugin(credentialStore)
    });
  // 2026-10-30 身份、设备与连接器的插件设计：统一授权端口（§4.2）+
  // 平台事实 + 出站网关先于连接条目挂载；桌面/移动是设备权威宿主。
  const authorizationAudit = await openSqliteAuthorizationAuditStore(database);
  const egressAudit = await openSqliteEgressAuditStore(database);
  await runtime.composition.mount({
    name: '@keeco/identity/authorization',
    plugin: createAuthorizationPortPlugin({
      hostAuthority: 'device',
      auditRequired: true,
      auditSink: (entry) => authorizationAudit.append(entry)
    })
  });
  const localHostFacts = personalHostFacts(
    options.hostProfile === 'mobile' ? 'mobile' : 'desktop',
    options.hostProfile === 'mobile'
      ? { platform: 'ios' }
      : {
          confidentialAppStorage:
            credentialStore !== null && (await secrets.state()) === 'available'
        }
  );
  Object.defineProperty(d, 'localHostFacts', {
    value: localHostFacts,
    enumerable: true,
    configurable: true,
    writable: true
  });
  await runtime.composition.mount({
    name: '@keeco/connections/host-facts',
    plugin: createHostFactsPlugin(localHostFacts)
  });
  await runtime.composition.mount({
    name: '@keeco/connections/egress',
    plugin: createEgressPlugin({
      auditRequired: true,
      auditSink: (entry) => egressAudit.append(entry)
    })
  });
  // §5 核心存储：每安装 SQLite；schema 随域迁移（工厂内建表）。
  const connectionCoreStore = await openSqliteConnectionCoreStore(database);
  await migrateSqliteProviderAppOwners(database);
  // §7.5 设备端远端调用面：已关联（connected）云端账号给出目标；凭据逐次
  // 取自出站登记（轮换/撤销即时生效）。无关联或无登记时通道如实拒绝，
  // 按固定linkId核验归属与登记来源，绝不取首条链接或回退到其他账号。
  const remoteCloudLinks = openSqliteAccountConnections(database, outboundSealer);
  const remoteConnectionTargets = createRemoteConnectionTargets({
    currentOwner: async () => {
      const actor = await resolveActor();
      return actor?.ownerId
        ? { ownerId: actor.ownerId, tenantId: actor.tenantId, userId: actor.userId }
        : null;
    },
    links: remoteCloudLinks,
    trust: deviceTrust
  });
  const connections = createConnectionsPlugin({
    ...(credentialStore ? {} : { store: null }),
    ...(connectionCoreStore ? { coreStore: connectionCoreStore } : { coreStore: null }),
    egress: runtime.context.egress,
    hostFacts: localHostFacts,
    authorization: runtime.context.authorization,
    evaluatorPort: runtime.context.authorization,
    remoteIndex: createHttpRemoteConnectionIndex(remoteConnectionTargets),
    remoteInvoke: createHttpRemoteInvokeChannel(remoteConnectionTargets),
    legacyOwner: async (accountId, reader) => {
      const sql = 'SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=?';
      const row = (await (reader ?? database).query(sql, [accountId])).rows[0];
      if (!row) return null;
      const ownerId = String(row.owner_id);
      requireOwnerAtCommit(sql + ' AND owner_id=?', [accountId, ownerId]);
      return ownerId;
    },
    resolveOwnerId: async (tenantId, userId, reader) => {
      const sql = `SELECT h.owner_id FROM host_owners h
          JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id
          JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
          WHERE h.singleton=1 AND u.status='active' AND h.tenant_id=? AND u.id=?`;
      const row = (await (reader ?? database).query(sql, [tenantId, userId])).rows[0];
      if (!row) return null;
      const ownerId = String(row.owner_id);
      requireOwnerAtCommit(sql + ' AND h.owner_id=?', [tenantId, userId, ownerId]);
      return ownerId;
    }
  });
  await runtime.composition.mount({
    name: '@keeco/plugins/connections',
    projection: connectionsProjection,
    plugin: {
      ...connections,
      inject: Inject.resolve(connections.inject, { sqliteDatabase: null })
    }
  });
  // 认证方式（§12）：桌面/移动发起授权（含 CLI）；设备码与秘密表单常备。
  await runtime.composition.mount(
    authMethodRegistration(
      '@keeco/connections/auth-device-code',
      createDeviceCodeAuthMethod(),
      runtimePluginControls
    )
  );
  await runtime.composition.mount(
    authMethodRegistration(
      '@keeco/connections/auth-oauth-pkce',
      createOAuthPkceAuthMethod(),
      runtimePluginControls
    )
  );
  await runtime.composition.mount(
    authMethodRegistration(
      '@keeco/connections/auth-secret-input',
      createSecretInputAuthMethod(),
      runtimePluginControls
    )
  );
  await runtime.composition.mount(
    authMethodRegistration(
      '@keeco/connections/auth-cli',
      createCliAuthMethod({ command: 'tencent-meeting' }),
      runtimePluginControls
    )
  );
  await runtime.composition.mount(
    authMethodRegistration(
      '@keeco/connections/auth-mcp',
      createMcpAuthMethod(),
      runtimePluginControls
    )
  );
  await runtime.composition.mount({
    name: '@keeco/plugins/connections/host-network',
    plugin: createHostNetworkPlugin(options.peerNetwork)
  });
  await runtime.composition.mount({
    name: '@keeco/plugins/connections/device-discovery',
    plugin: createDeviceDiscoveryPlugin(createMdnsDeviceDiscoveryDriver())
  });
  const enterprise = createEnterpriseLinkPlugin({
    links: openSqliteAccountConnections(database, outboundSealer),
    credentials: deviceTrust,
    newDeviceKey: newSessionToken,
    deviceName: 'KeeCo 桌面应用',
    userAgent: 'KeeCo Desktop',
    ...(options.outboundEnrollment?.fetchImpl
      ? { fetchImpl: options.outboundEnrollment.fetchImpl }
      : {})
  });
  const device = outboundSealer
    ? createLocalDeviceLinkPlugin(
        await openSqlitePeerTrustStore(database, outboundSealer),
        options.peerAdvertisement ?? createPeerAdvertisement()
      )
    : undefined;
  await runtime.composition.mountAll([
    {
      name: starmapPackage,
      plugin: createStarmapPlugin({ enterprise, ...(device ? { device } : {}) }),
      projection: starmapProjection
    }
  ]);
  const desktopSystem = await mountDesktopSystemPlugins({
    platform: d.hostPlatform,
    composition: runtime.composition,
    channel: options.hostProfile === 'mobile' ? undefined : options.hostKey,
    nativeComputer: !!nativeComputer,
    authority: d.localHostPlugin,
    installationId: (key) => d.hostInstallationIds.get(key),
    owner: () => owners.current()
  });
  return {
    runtime,
    desktopSystem,
    nativeComputer,
    commandPlugins,
    permissionPolicy,
    database,
    localProviderFetch,
    ownerSettings,
    businessPermissions,
    runtimePluginControls,
    maintenance,
    sessions,
    owners,
    meta,
    sessionResources,
    videoJobs,
    get localVideoGateway() {
      return localVideoGateway;
    },
    set localVideoGateway(value) {
      localVideoGateway = value;
    },
    artifacts,
    materialPolicy,
    materials,
    publications,
    syncState,
    handoffs,
    claims,
    sqlitePlaceholder,
    syncQuery,
    handoffGovernance,
    syncRuntime,
    status,
    deviceTrust,
    connectedModels,
    resolveActor,
    host,
    externalSkillPackages,
    authorityCeilingSource,
    localExecutionPrincipal,
    observeCalendar,
    credentialStore,
    localHostFacts,
    connectionCoreStore,
    remoteCloudLinks,
    remoteConnectionTargets
  };
}

/** @internal */
export type RuntimeScope = BootScope & Awaited<ReturnType<typeof composeRuntime>>;
