import { createDocumentContentStore } from '@keeco/document';
import { CapabilityPermissions } from '@keeco/execution-plane';
import { enterpriseContextsOfAccount, pgOwnsPersonalPluginPartition } from '@keeco/identity';
import { PairingAuthority, SqlEnterpriseDeviceStore } from '@keeco/interaction-node';
import {
  InMemoryInteractionStore,
  LeaseManager,
  RecoveryService,
  SqlEnterpriseAttachEndpointStore,
  SqlInteractionStore,
  ResourceManager
} from '@keeco/interaction-runtime';
import { ControlChannel, FrameHub, ViewGateway } from '@keeco/interaction-view';
import {
  BrowserFrameSource,
  BrowserHumanPort,
  CAPACITY_OCCUPYING_STATUSES,
  ProviderRegistry,
  ProviderRouter,
  createBrowserUseCordisPlugin,
  defineBrowserUsePlugin
} from '@keeco/plugins/browser';
import {
  ProviderRegistry as ComputerProviderRegistry,
  createComputerUseCordisPlugin,
  defineComputerUsePlugin
} from '@keeco/plugins/computer-use';
import {
  DocumentCollaboration,
  registerDocumentCollaborationRoutes
} from '../document-collaboration.js';
import type { KeeCoComputerGrant } from '../interaction-availability.js';
import {
  createArtifactOwnedAttachmentPort,
  createLedgerAuthoritySource,
  type InteractionIdentityDirectory
} from '../interaction-compose.js';
import { startComputerFrames } from '../interaction-computer-frames.js';
import { registerInteractionEnterpriseDeviceRoutes } from '../interaction-enterprise-devices.js';
import {
  createEnterpriseAttachResolver,
  registerInteractionEnterpriseAttachRoutes
} from '../interaction-enterprise.js';
import { createHumanInteractionLauncher } from '../interaction-human-launch.js';
import { createInteractionNotifier } from '../interaction-notify.js';
import { InteractionOpsHealth } from '../interaction-ops.js';
import { SqlDocumentStore } from '@keeco/document';
import { newEntityId } from '@keeco/ids';
import { mcpRuntimeCapabilityStatement } from '@keeco/protocol-mcp';
import { postgresEngine } from '@keeco/storage';
import { registerArtifactRoutes } from '../artifacts.js';
import { registerFileRoutes } from '../files.js';
import { SqlFileCatalog } from '@keeco/files';
import { registerReportRoutes } from '../reports.js';
import { registerMcpAdminRoutes } from '../mcp-admin.js';
import type { PlatformRoutesScope } from './platform-routes.js';

/** @internal */
export async function mountInteractionServices(d: PlatformRoutesScope) {
  const {
    accountParticipation,
    app,
    artifacts,
    composition,
    computerUseComposable,
    computerUseDriverFailure,
    config,
    documentStore,
    fileReadPolicy,
    hasTenantPermission,
    installedMcp,
    installedMcpStore,
    interactionPermissionBoundary,
    mcpInputDecisions,
    monitor,
    notifications,
    pool,
    runStore,
    runtime
  } = d;
  // Installed-MCP management (P25d, round 25): operator approval/revocation
  // of outbound connections and the elicitation decision surface. The
  // directory is the sole authority — every route judges mcp.approve per
  // request, fail-closed when the authorization plane is absent.
  if (installedMcp && installedMcpStore && mcpInputDecisions) {
    registerMcpAdminRoutes(app, {
      owner: installedMcp,
      store: installedMcpStore,
      decisions: mcpInputDecisions,
      workspaceId: config.runtime.workspaceId,
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal) throw new Error('MCP admin route reached without a session principal');
        return {
          tenantId: principal.user.tenantId,
          userId: principal.user.id
        };
      },
      hasPermission: async (actor, permission) =>
        (await pgOwnsPersonalPluginPartition(pool!, actor)) ||
        hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
      // R08.6: derive the public statement from the operations the MCP
      // runtime actually implements — never a bare support constant.
      capabilities: () => mcpRuntimeCapabilityStatement()
    });
  }
  // Artifact storage (P13): any authenticated principal uploads/reads within
  // their own tenant — the tenant boundary is the isolation, no admin role.
  if (artifacts) {
    registerReportRoutes(app, {
      service: artifacts,
      resolveActor: (request) => {
        const principal = request.sessionPrincipal;
        if (!principal) throw new Error('report_session_required');
        return { tenantId: principal.user.tenantId, userId: principal.user.id };
      }
    });
    registerArtifactRoutes(app, {
      ...(fileReadPolicy ? { withRead: fileReadPolicy } : {}),
      service: artifacts,
      resolveActor: (request) => {
        const principal = request.sessionPrincipal;
        if (!principal) throw new Error('Artifact route reached without a session principal');
        return {
          tenantId: principal.user.tenantId,
          userId: principal.user.id
        };
      }
    });
  }
  const webFileCatalog =
    pool && artifacts
      ? new SqlFileCatalog(
          postgresEngine(pool),
          new SqlDocumentStore(postgresEngine(pool), createDocumentContentStore(config.artifacts)),
          { attachmentIds: 'publication', directoryIndex: false }
        )
      : null;
  registerFileRoutes(app, {
    ...(webFileCatalog ? { commandsForRequest: () => webFileCatalog } : {}),
    ...(fileReadPolicy && d.applicationPolicy
      ? {
          withManage: (request, actor, write) =>
            d.applicationPolicy!.withResourceAccess(
              request.sessionPrincipal?.accountAuthentication,
              actor,
              'files',
              ['files.manage'],
              write,
              true
            ),
          withRead: (request, actor, capability, read) =>
            fileReadPolicy(request, actor, capability, () =>
              capability === 'files.read' &&
              (request.query as { kind?: string }).kind === 'document'
                ? d.applicationPolicy!.withResourceAccess(
                    request.sessionPrincipal?.accountAuthentication,
                    actor,
                    'documents',
                    ['documents.read'],
                    read
                  )
                : read()
            )
        }
      : {}),
    catalog: webFileCatalog,
    resolveActor: (request) => {
      const principal = request.sessionPrincipal;
      if (!principal) throw new Error('File route reached without a session principal');
      return { tenantId: principal.user.tenantId, userId: principal.user.id };
    }
  });
  registerDocumentCollaborationRoutes(app, {
    store:
      pool && documentStore ? new DocumentCollaboration(postgresEngine(pool), documentStore) : null,
    resolveActor: (request) => {
      const principal = request.sessionPrincipal;
      if (!principal) throw new Error('Document route reached without a session principal');
      return { tenantId: principal.user.tenantId, userId: principal.user.id };
    }
  });
  // Interaction routes (WP06) + real provider composition (WP07 slice A):
  // the store follows the database config (PG ledger when configured,
  // in-memory for single-node no-database setups), with lease manager, watch
  // gateway and control channel shared across requests. The Playwright
  // provider mounts only when the operator opted in via config.browserUse
  // AND the planes its adapters need exist (database + artifacts + identity);
  // otherwise the stack stays provider-less — view negotiation reports the
  // provider unavailable (A28-precise) and the executor refuses
  // provider_missing instead of faking.
  const interactionStore = pool
    ? new SqlInteractionStore(postgresEngine(pool, { detached: true }))
    : new InMemoryInteractionStore();
  const interactionLeases = new LeaseManager({ store: interactionStore });
  const interactionGateway = new ViewGateway();
  // Frame rings + lane fan-out. Without the composed provider there is no
  // frame source either, so rings stay empty — the lanes are live but
  // honestly frameless; with the provider (below) the screencast source
  // ingests per-resource captures (WP07 slice B).
  const interactionHub = new FrameHub();
  const interactionFenceOf = async (resourceId: string): Promise<number> => {
    const resource = await interactionStore.getResource(resourceId);
    return resource ? Number(resource.fence) : -1;
  };
  const browserUseConfig = config.browserUse;
  // Authoritative account directory (AGENTS.md accountId 边界): the
  // interaction domain keys every owner by identity_accounts.id — proof
  // recheck, legacy-subject compat resolution and the attachment-plane
  // owner-context conversion all live behind it, fail-closed. Absent
  // without a database, which keeps the stack provider-less (honest).
  const interactionAccountDirectory: InteractionIdentityDirectory | null = accountParticipation
    ? {
        kind: 'account',
        subjectOfAuthentication: (auth) => accountParticipation.accountOfAuthentication(auth),
        subjectOfUser: (id) => accountParticipation.accountOfUser(id),
        ownerContextOfSubject: (id) => accountParticipation.ownerContextOfAccount(id)
      }
    : null;
  // One attachment port shared by the browser driver (uploads/downloads)
  // and the frame source (captures) — same owner-scoped admission path for
  // all families. WP08: the computer family's observation images ride the
  // SAME port (its idempotency key and admission limits are
  // family-neutral; the 'browser-' artifact-name prefix is a historical
  // cosmetic that also covers computer screenshots — renaming would break
  // replay identity of existing browser artifacts, so it stays).
  const interactionAttachments =
    (browserUseConfig || config.computerUse) && artifacts && interactionAccountDirectory
      ? createArtifactOwnedAttachmentPort({
          artifacts,
          identity: interactionAccountDirectory
        })
      : null;
  // WP12 step 1 enterprise attach overlay (A23): tenant-admin-registered
  // browser endpoints resolved through LIVE account memberships at every
  // browser.open — leaving a tenant or revoking a row drops the endpoint
  // from the next resolution, while the account and its personal resources
  // stay untouched. Database-backed by construction: without a pool there
  // is no registry and attach stays config-only (honest absence).
  const enterpriseAttachStore = pool
    ? new SqlEnterpriseAttachEndpointStore(postgresEngine(pool, { detached: true }))
    : null;
  const enterpriseAttachResolver =
    pool && enterpriseAttachStore
      ? createEnterpriseAttachResolver({
          store: enterpriseAttachStore,
          contextsOfAccount: (accountId) => enterpriseContextsOfAccount(pool, accountId)
        })
      : null;
  if (pool && enterpriseAttachStore) {
    registerInteractionEnterpriseAttachRoutes(app, {
      pool,
      store: enterpriseAttachStore,
      contextsOfAccount: (accountId) => enterpriseContextsOfAccount(pool, accountId),
      // AGENTS.md 企业策略 — revoking an endpoint invalidates its in-flight
      // bindings NOW, not at each lease's TTL: every live resource sealed to
      // this exact registry row gets a resource-scoped tombstone (fence
      // bump + lease kill in one transaction), and the fence move drops
      // watch tickets and live view lanes proactively. The recovery sweep's
      // reaper then performs the real lifecycle close (attach dispose
      // detaches; it never kills the host browser). Same-ref re-registered
      // rows are new entities and never match the sealed endpointId.
      onEndpointRevoked: async ({ id, ref }) => {
        const sealed = await interactionStore.listResourcesByAttachEndpoint(
          id,
          CAPACITY_OCCUPYING_STATUSES
        );
        for (const resource of sealed) {
          await interactionStore.writeTombstone({
            tombstoneId: newEntityId(),
            resourceId: resource.id,
            reason: `enterprise-endpoint-revoked:${ref}`,
            now: new Date()
          });
          // The tombstone raises the fence (new work needs a fresh epoch);
          // existing leases are revoked explicitly too — mirroring the
          // owner stop face — so an in-flight controller token fails the
          // CAS immediately instead of riding its TTL.
          const active = (await interactionStore.listActiveLeases()).find(
            (lease) => lease.resourceId === resource.id
          );
          if (active)
            await interactionLeases.revoke({
              leaseId: active.id,
              reason: `enterprise-endpoint-revoked:${ref}`
            });
          interactionGateway.fenceMoved(resource.id, Number(resource.fence) + 1);
          interactionHub.fenceMoved(resource.id, true);
        }
      }
    });
  }
  // WP12 step 1 enterprise device overlay (A23, 设备): tenant admins register
  // company-provided paired nodes; LIVE membership is the sole entitlement,
  // so leaving a tenant or revoking a row drops the device from the next
  // discovery while the node credential and its pairing account stay
  // untouched. Eligibility consumption rides the WP08/WP11 remote-provider
  // dispatch seam; the registry and discovery face land now. Without a pool
  // there is no registry (honest absence).
  if (pool) {
    registerInteractionEnterpriseDeviceRoutes(app, {
      pool,
      store: new SqlEnterpriseDeviceStore(postgresEngine(pool, { detached: true })),
      contextsOfAccount: (accountId) => enterpriseContextsOfAccount(pool, accountId)
    });
  }
  // WP12 step 2 remote-node entitlement: resolved LIVE at every boundary
  // from the two existing authorities — the account's own paired nodes
  // (PairingAuthority, mounted with the node link further below, hence the
  // late binding) plus enterprise-dispatched devices intersected with live
  // memberships. No new permission store is introduced; a revoked node
  // credential, an enterprise exit, or a device/ban/registration change
  // drops out of the set on the next boundary evaluation.
  let pairingAuthorityForEntitlement: PairingAuthority | undefined;
  let remoteProviderRouter: ProviderRouter | undefined;
  const entitlementPool = pool;
  const enterpriseDevicesForEntitlement =
    entitlementPool === null
      ? null
      : new SqlEnterpriseDeviceStore(postgresEngine(entitlementPool, { detached: true }));
  const remoteNodeEntitlement =
    entitlementPool === null || enterpriseDevicesForEntitlement === null
      ? undefined
      : {
          entitledNodeIds: async (accountId: string): Promise<readonly string[]> => {
            const own = (pairingAuthorityForEntitlement?.accountNodes(accountId) ?? [])
              .filter((node) => node.revokedAt === null)
              .map((node) => node.claims.nodeId);
            const tenants = await enterpriseContextsOfAccount(entitlementPool, accountId);
            const dispatched = await enterpriseDevicesForEntitlement.listActive(
              tenants.map((tenant) => tenant.tenantId)
            );
            return [...new Set([...own, ...dispatched.map((device) => device.nodeId)])];
          }
        };
  const browserUsePlugin =
    browserUseConfig &&
    interactionAttachments &&
    interactionAccountDirectory &&
    interactionPermissionBoundary
      ? await defineBrowserUsePlugin(
          {
            store: interactionStore,
            authoritySource: interactionPermissionBoundary!.authority(
              createLedgerAuthoritySource({
                runStore,
                directory: interactionAccountDirectory
              })
            ),
            launchRoot: browserUseConfig.launchRoot,
            attachments: interactionAttachments,
            ...(browserUseConfig.devServices.length === 0
              ? {}
              : { devServices: [...browserUseConfig.devServices] }),
            node: {
              nodeId: browserUseConfig.nodeId,
              authorityDomain: browserUseConfig.authorityDomain
            },
            launch: {
              headless: browserUseConfig.headless,
              ...(browserUseConfig.viewport === null
                ? {}
                : { viewport: { ...browserUseConfig.viewport } }),
              closeTimeoutMs: browserUseConfig.closeTimeoutMs
            },
            ...(browserUseConfig.attachEndpoints.length === 0
              ? {}
              : {
                  attachEndpoints: browserUseConfig.attachEndpoints.map((endpoint) => ({
                    ...endpoint
                  }))
                }),
            ...(enterpriseAttachResolver ? { enterpriseAttach: enterpriseAttachResolver } : {}),
            ...(remoteNodeEntitlement ? { remoteNodeEntitlement } : {}),
            remoteNodeOf: (alias: string) => remoteProviderRouter?.nodeOf(alias) ?? null,
            leaseTtlMs: browserUseConfig.leaseTtlMs,
            // WP12 step 5: per-node capacity limit enforced at the open
            // boundary (refusal `capacity_exceeded`, recovery retry).
            capacity: { maxLive: browserUseConfig.maxLiveResourcesPerNode }
          },
          new ProviderRegistry()
        )
      : null;
  if (browserUseConfig && !browserUsePlugin) {
    app.log.warn(
      'browserUse configured but the artifact/account-directory/database plane is absent — the interaction stack stays provider-less'
    );
  }
  if (browserUsePlugin) {
    remoteProviderRouter = browserUsePlugin.router;
    // Module ownership: the browser builtin plugin registers `ctx.browserUse`
    // and releases the provider through its fiber. The composition root's
    // shutdown hook still calls close(); the bundle memoizes it.
    await composition.mount({
      name: '@keeco/plugins/browser',
      plugin: createBrowserUseCordisPlugin(browserUsePlugin)
    });
  }
  // WP08 minimal vertical: the computer.* family composes under the
  // one-condition gate verified before the session face (pinned driver
  // digest + planes). Everything the family needs is the SHARED
  // interaction infrastructure above — store, leases, attachments,
  // account directory — plus its own provider/service/registry. Missing
  // pieces stay honest: absent plugin = provider_missing answers, and the
  // reason is on the boot log.
  const computerUsePlugin =
    config.computerUse &&
    computerUseComposable &&
    interactionAttachments &&
    interactionAccountDirectory &&
    interactionPermissionBoundary
      ? await defineComputerUsePlugin(
          {
            store: interactionStore,
            authoritySource: interactionPermissionBoundary!.authority(
              createLedgerAuthoritySource({
                runStore,
                directory: interactionAccountDirectory
              })
            ),
            attachments: interactionAttachments,
            node: {
              nodeId: config.computerUse.nodeId,
              authorityDomain: config.computerUse.authorityDomain
            },
            driver: {
              binaryPath: config.computerUse.driverBinary,
              ...(config.computerUse.driverSocket
                ? { socketPath: config.computerUse.driverSocket }
                : {}),
              version: config.computerUse.driverVersion,
              timeoutMs: config.computerUse.driverTimeoutMs
            },
            leaseTtlMs: config.computerUse.leaseTtlMs,
            // WP12 step 5 discipline, family-wide: quarantined rows count
            // toward the per-node limit (a leaked app blocks new work).
            capacity: { maxLive: config.computerUse.maxLiveResourcesPerNode }
          },
          new ComputerProviderRegistry()
        )
      : null;
  if (config.computerUse && computerUseDriverFailure) {
    app.log.warn(
      `computerUse configured but the pinned driver failed verification (${computerUseDriverFailure}) — the computer.* family stays absent`
    );
  } else if (config.computerUse && !computerUsePlugin) {
    app.log.warn(
      'computerUse configured but the artifact/account-directory plane is absent — the computer.* family stays absent'
    );
  }
  if (computerUsePlugin) {
    // Module ownership: the computer builtin plugin registers
    // `ctx.computerUse` and releases the provider through its fiber.
    await composition.mount({
      name: '@keeco/plugins/computer-use',
      plugin: createComputerUseCordisPlugin(computerUsePlugin)
    });
  }
  // WP12 step 5 运维页: in-process retention of the last recovery sweep
  // facts, read by the ops route below. Memory by design — the ledger stays
  // the only authority; a restart honestly reports "no sweep ran yet".
  const interactionOpsHealth = new InteractionOpsHealth(
    browserUseConfig
      ? {
          sweepEnabled: browserUseConfig.recoverySweepIntervalMs > 0,
          intervalMs: browserUseConfig.recoverySweepIntervalMs,
          orphanGraceMs: browserUseConfig.orphanGraceMs,
          providerComposed: browserUsePlugin !== null
        }
      : { sweepEnabled: false, providerComposed: false }
  );
  // WP13 step 5 owner notifications (takeover needed / resource quarantined):
  // database-backed notification plane + delegation gate in the config. Null
  // without either — the paths above then run silently, never fake-sent.
  const interactionNotifier =
    browserUseConfig?.ownerNotifications && notifications && interactionAccountDirectory && runStore
      ? createInteractionNotifier({
          sink: notifications,
          directory: interactionAccountDirectory,
          runStore
        })
      : null;
  // The capture runner: driver screencast → owner-scoped attachment →
  // FrameHub ring (WP07 slice B). Invalidation-driven frames, rate-gated;
  // session close/restart detaches automatically via provider events.
  // Drop reasons surface rate-limited (≤1/5s per reason): dropping frames
  // is by design, an invisible drop chain is not (2026-10-15 S3 lesson).
  if (browserUsePlugin && interactionAttachments) {
    // Revocation sweep (2026-10-16 gap): the frame source's use guard hands
    // a refused resource here — the SAME invalidation endpoint DELETE runs
    // (tombstone + explicit lease revoke + fence move), so an established
    // watch is cut by the fence and renegotiation refuses at viewFacts.
    // The recovery reaper later performs the real lifecycle close (attach
    // dispose; the host browser is never killed). Capture must not outlive
    // its enterprise authority as "owner history".
    const closeUnauthorizedResource = async (resourceId: string, code: string): Promise<void> => {
      const resource = await interactionStore.getResource(resourceId);
      if (!resource) return;
      await interactionStore.writeTombstone({
        tombstoneId: newEntityId(),
        resourceId,
        reason: `authorization-revoked:${code}`,
        now: new Date()
      });
      const active = (await interactionStore.listActiveLeases()).find(
        (lease) => lease.resourceId === resourceId
      );
      if (active)
        await interactionLeases.revoke({
          leaseId: active.id,
          reason: `authorization-revoked:${code}`
        });
      interactionGateway.fenceMoved(resourceId, Number(resource.fence) + 1);
      interactionHub.fenceMoved(resourceId, true);
    };
    const frameDropLastLogged = new Map<string, number>();
    const frameSource = new BrowserFrameSource(
      {
        store: interactionStore,
        provider: browserUsePlugin.provider,
        attachments: interactionAttachments,
        // Enterprise use-boundary on the frame path: frames are
        // owner-attributed, so the re-check runs as the resource owner.
        // 1s throttle = bounded staleness of continued production.
        useGuard: (input) => browserUsePlugin.service.resourceUseGuard(input),
        guardRecheckIntervalMs: 1_000,
        viewerDemand: interactionHub,
        onUnauthorized: (resourceId, code) => closeUnauthorizedResource(resourceId, code),
        onDropped: (reason) => {
          const bucket = reason.split(':')[0]!;
          const last = frameDropLastLogged.get(bucket) ?? 0;
          if (Date.now() - last < 5_000) return;
          frameDropLastLogged.set(bucket, Date.now());
          app.log.warn(`interaction frame dropped (${reason})`);
        }
      },
      interactionHub
    );
    frameSource.start();
    // Boot-time visibility (2026-10-15 S3 rerun-15-08 lesson): a zero-frame
    // run must distinguish "the capture runner never started" from "no
    // captures arrived" — this line is the one datum that splits them.
    app.log.info('interaction frame source started (screencast → attachments → FrameHub)');
    app.addHook('onClose', async () => {
      await frameSource.stop();
    });
  } else if (browserUsePlugin) {
    // The provider exists but no attachment plane: casts could never write
    // a frame. Say so at boot rather than failing per-capture forever.
    app.log.warn(
      'browserUse composed without an attachment plane — screencast frames cannot persist'
    );
  }
  // Graceful shutdown kills every live driver session — a clean exit that
  // leaks Chromium is the §21 orphan failure (WP07 acceptance counts them).
  // Runs after the frame-source hook above (Fastify runs onClose in
  // registration order), so casting detaches before the browsers die.
  if (browserUsePlugin) {
    app.addHook('onClose', async () => {
      const disposal = await browserUsePlugin.close();
      if (disposal.leftovers > 0) {
        app.log.warn(
          `browser-use shutdown left ${disposal.leftovers} driver leftovers (${disposal.disposed} sessions disposed)`
        );
      }
    });
  }
  // WP08: same §21 orphan rule for the computer family — a graceful exit
  // that leaks a launched app instance is a failure, not a cleanup detail.
  if (computerUsePlugin) {
    app.addHook('onClose', async () => {
      const disposal = await computerUsePlugin.close();
      if (disposal.leftovers > 0) {
        app.log.warn(
          `computer-use shutdown left ${disposal.leftovers} app leftovers (${disposal.disposed} driver sessions disposed)`
        );
      }
    });
  }
  // Periodic recovery sweep (WP12 step 5): the §9.3 recovery path the
  // RecoveryService was built for, previously composed nowhere — after an
  // API crash, DB leases stayed active forever and orphaned resources wedged
  // ready/active. Each tick scans (expire dead leases with fence bump +
  // quiescent-pending on desktop surfaces; reconcile undetermined
  // operations) then reaps orphaned ready/active resources through the REAL
  // close path (tombstone → revoke → drain → provider.close). Quiescent-
  // pending surfaces, live leases, open operations and within-grace rows
  // are never reaped; quarantined outcomes surface their leftovers (A20).
  // Only the browserUse section's own resources are swept — the section
  // opts in, and without a provider the reaper honestly reports no-closer.
  if (browserUseConfig && browserUseConfig.recoverySweepIntervalMs > 0) {
    const reapCloser = browserUsePlugin
      ? new ResourceManager({ store: interactionStore, provider: browserUsePlugin.provider })
      : null;
    const interactionRecovery = new RecoveryService({
      store: interactionStore,
      // In-process local driver: there is no node journal to consult. The
      // honest answer to "journal receipt?" is null, which preserves an
      // undetermined effect as `unknown` instead of inventing evidence
      // (§9.3). Remote-node journals enter when WP10 nodes hold the lease.
      journal: { queryReceipt: async () => null },
      ...(reapCloser ? { reaper: reapCloser } : {})
    });
    let sweepInFlight = false;
    const sweepInteraction = async (): Promise<void> => {
      if (sweepInFlight) return;
      sweepInFlight = true;
      try {
        const now = new Date();
        const scan = await interactionRecovery.scan(now);
        const reap = await interactionRecovery.reapOrphanResources(now, {
          graceMs: browserUseConfig.orphanGraceMs
        });
        interactionOpsHealth.recordScan(scan, now);
        interactionOpsHealth.recordReap(reap, now);
        for (const entry of reap.reaped) {
          const suffix =
            entry.outcome === 'quarantined'
              ? ` (quarantined; leftovers: ${entry.leftovers.map((l) => l.ref).join(',') || 'none'})`
              : '';
          app.log.warn(`interaction recovery reaped orphan resource ${entry.resourceId}${suffix}`);
          monitor.record({
            layer: 'L3',
            level: entry.outcome === 'quarantined' ? 'error' : 'warn',
            component: 'interaction',
            name: 'resource.reaped',
            message: `${entry.resourceId} ${entry.outcome}${suffix}`
          });
          // 重要变化 (WP13 step 5): a quarantine is the one reap outcome a
          // human must look at; a clean reap is routine hygiene, no signal.
          if (interactionNotifier && entry.outcome === 'quarantined') {
            const resource = await interactionStore.getResource(entry.resourceId);
            if (resource) {
              await interactionNotifier.notifyQuarantined({
                ownerSubjectId: resource.ownerSubjectId,
                resourceId: entry.resourceId,
                leftovers: entry.leftovers
              });
            }
          }
        }
        if (scan.expiredLeases.length + scan.unknownOperations.length > 0) {
          app.log.info(
            `interaction recovery scan: ${scan.expiredLeases.length} lease(s) expired, ` +
              `${scan.unknownOperations.length} unknown, ${scan.archivedOperations.length} archived, ` +
              `${scan.settledFromJournal.length} settled from journal`
          );
        }
      } catch (error) {
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'interaction',
          name: 'recovery.sweep_failed',
          message: error instanceof Error ? error.message : String(error)
        });
        interactionOpsHealth.recordFailure(
          error instanceof Error ? error.message : String(error),
          new Date()
        );
      } finally {
        sweepInFlight = false;
      }
    };
    const sweepTimer = setInterval(() => {
      void sweepInteraction();
    }, browserUseConfig.recoverySweepIntervalMs);
    sweepTimer.unref?.();
    // Boot-time adoption pass (§9.3 restart recovery): what this process
    // (or its predecessor) left behind settles before the first tick.
    void sweepInteraction();
    app.addHook('onClose', async () => {
      clearInterval(sweepTimer);
    });
  }
  // Human input port over the live driver; without a provider nothing can
  // execute and admitted-by-CAS input still refuses precisely at the
  // executor boundary instead of pretending.
  const browserHuman = browserUsePlugin
    ? new BrowserHumanPort({
        store: interactionStore,
        provider: browserUsePlugin.provider,
        // AGENTS.md 企业策略: human input/live observation on an
        // enterprise-sealed resource re-verifies the exact endpoint row +
        // live membership — the same verdict the tool face enforces.
        useGuard: (input) => browserUsePlugin.service.resourceUseGuard(input)
      })
    : null;
  const resourceUseGuard = async (input: { subjectId: string; resourceId: string }) => {
    const resource = await interactionStore.getResource(input.resourceId);
    if (resource?.launchSpec.kind === 'computer' && computerUsePlugin)
      return computerUsePlugin.service.resourceUseGuard(input);
    if (resource?.launchSpec.kind === 'browser' && browserUsePlugin)
      return browserUsePlugin.service.resourceUseGuard(input);
    return {
      refused: {
        code: 'authorization_revoked',
        message: 'Resource authorization is unavailable',
        recovery: 'stop'
      }
    };
  };
  const computerHuman = computerUsePlugin
    ? new BrowserHumanPort({
        store: interactionStore,
        provider: computerUsePlugin.provider,
        native: true,
        useGuard: resourceUseGuard,
        prepareAction: (action, envelope) =>
          computerUsePlugin.provider.prepareHumanAction(action, envelope)
      })
    : null;
  const humanFor = async (resourceId: string) => {
    const resource = await interactionStore.getResource(resourceId);
    const port = resource?.launchSpec.kind === 'computer' ? computerHuman : browserHuman;
    if (!port) throw new Error('Resource provider unavailable');
    return port;
  };
  const interactionHuman =
    browserHuman || computerHuman
      ? {
          execute: async (input: Parameters<BrowserHumanPort['execute']>[0]) =>
            (await humanFor(input.controllerToken.resourceId)).execute(input),
          viewFacts: async (resourceId: string, accountId: string) =>
            (await humanFor(resourceId)).viewFacts(resourceId, accountId),
          observeFresh: async (resourceId: string) =>
            (await humanFor(resourceId)).observeFresh(resourceId),
          observeLive: async (resourceId: string, modes: readonly ('dom' | 'image')[]) =>
            (await humanFor(resourceId)).observeLive(resourceId, modes),
          currentTransformRevision: (resourceId: string) =>
            computerHuman?.currentTransformRevision(resourceId) ??
            browserHuman?.currentTransformRevision(resourceId) ??
            null
        }
      : null;
  if (computerUsePlugin && interactionAttachments) {
    const stopFrames = startComputerFrames({
      store: interactionStore,
      provider: computerUsePlugin.provider,
      attachments: interactionAttachments,
      hub: interactionHub,
      authorize: async (accountId, resourceId) =>
        !('refused' in (await resourceUseGuard({ subjectId: accountId, resourceId }))),
      onError: () => app.log.warn('Computer Use live capture failed')
    });
    app.addHook('onClose', stopFrames);
  }
  const interactionExecutor = interactionHuman ?? {
    async execute() {
      return {
        refused: {
          code: 'provider_missing',
          message: 'no interaction provider composed in this profile'
        }
      };
    }
  };
  const interactionControl = new ControlChannel(
    interactionStore,
    interactionExecutor,
    interactionHuman ?? { currentTransformRevision: () => null }
  );
  const computerSettings = pool
    ? new CapabilityPermissions(pool, runtime.harness.capabilityCatalog.list)
    : null;
  const readComputerSetting = async (accountId: string) => {
    const owner = await interactionAccountDirectory?.ownerContextOfSubject(accountId);
    if (!computerSettings || !owner) throw new Error('computer_owner_unavailable');
    return computerSettings.resourceAccessSetting(owner.userId, 'computer.open');
  };
  const readComputerSwitch = async (accountId: string): Promise<KeeCoComputerGrant> => {
    const current = await readComputerSetting(accountId);
    return current.enabled ? 'granted' : current.configured ? 'denied' : 'unset';
  };
  const humanLauncher = interactionAccountDirectory
    ? createHumanInteractionLauncher({
        store: interactionStore,
        directory: interactionAccountDirectory,
        workspaceId: config.runtime.workspaceId,
        keecoGrant: readComputerSwitch,
        browser:
          browserUsePlugin && browserUseConfig
            ? {
                provider: browserUsePlugin.provider,
                nodeId: browserUseConfig.nodeId,
                maxLive: browserUseConfig.maxLiveResourcesPerNode
              }
            : null,
        computer:
          computerUsePlugin && config.computerUse
            ? {
                provider: computerUsePlugin.provider,
                nodeId: config.computerUse.nodeId,
                maxLive: config.computerUse.maxLiveResourcesPerNode
              }
            : null
      })
    : null;
  return {
    interactionStore,
    interactionLeases,
    interactionGateway,
    interactionHub,
    interactionFenceOf,
    browserUseConfig,
    interactionAccountDirectory,
    interactionAttachments,
    get pairingAuthorityForEntitlement() {
      return pairingAuthorityForEntitlement;
    },
    set pairingAuthorityForEntitlement(value) {
      pairingAuthorityForEntitlement = value;
    },
    browserUsePlugin,
    computerUsePlugin,
    interactionOpsHealth,
    interactionNotifier,
    resourceUseGuard,
    interactionHuman,
    interactionControl,
    computerSettings,
    readComputerSetting,
    readComputerSwitch,
    humanLauncher
  };
}

/** @internal */
export type InteractionServicesScope = PlatformRoutesScope &
  Awaited<ReturnType<typeof mountInteractionServices>>;
