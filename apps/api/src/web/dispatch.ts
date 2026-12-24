import type { AutomationHost } from '@keeco/automation';
import { configurationDeprecations } from '@keeco/config';
import { NativeAutomationExecution, SqlAutomationExecutionRecords } from '@keeco/execution-plane';
import { createAccountManagementSessions, type AccountAuthentication } from '@keeco/identity';
import type { HostManagement, ManagementTx } from '../management.js';
import { managementPlugins } from '../management-plugins.js';
import { managementRequestContext } from '../management-credentials.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { readSessionToken } from '../session-auth.js';
import { registerLoginDevices } from '../login-devices.js';
import type { Fiber } from '@keeco/cordis';
import { postgresEngine } from '@keeco/storage';
import { DebugSnapshotSweep } from '../debug-snapshot-sweep.js';
import { memoryChangeSourcePlugin } from '../memory-changes.js';
import { PersonalSpaceCleanup } from '../personal-space-cleanup.js';
import { automationRunNotifier, createAutomationAccess } from '@keeco/automation';
import { automationProvider } from '@keeco/plugins/composition/automation-provider';
import { archiveDueTraceTenants } from '@keeco/traces';
import {
  automationSignals,
  ownerReviewAutomation,
  pgAutomationOwner,
  pgAutomationSignalReader
} from '@keeco/execution-plane';
import { pgAutomationStore } from '../automations.js';
import { registerManagedAuthMode } from '../runtime-identity.js';
import { managementStorage } from '../storage/management-storage.js';
import { catalogUsageLabels } from '../storage/usage-statistics-hosts.js';
import type { ExecutionScope } from './execution.js';

/** @internal */
export async function composeDispatch(d: ExecutionScope) {
  const {
    agentLifecycle,
    agentPlatformStore,
    apiRouteRun,
    app,
    artifacts,
    blobStore,
    boundSessionEntryRef,
    catalogStore,
    composition,
    config,
    coreMemory,
    identityEngine,
    monitor,
    notifications,
    pool,
    roleDirectory,
    runPass,
    runStore,
    runtime,
    runtimePluginControls,
    scope,
    service,
    startupCleanup,
    traceObjectStore
  } = d;
  const sessionPass = async (): Promise<void> => {
    // US04: unified-session convergence — terminal projection, steer delivery,
    // crashed-delivery requeue and queue resume, all over durable facts.
    if (d.sessionScheduler) {
      try {
        await d.sessionScheduler.pump();
      } catch (error) {
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'agent-runtime',
          name: 'session_scheduler.tick_failed',
          message: error instanceof Error ? error.message : 'session scheduler tick failed'
        });
      }
    }
    // US06: wake due goals into controlled inputs (same admission, same
    // ledger; the stop epoch and quotas gate revival).
    if (d.sessionGoalContinuation) {
      try {
        const outcomes = await d.sessionGoalContinuation.wakeDue();
        for (const outcome of outcomes) {
          if (outcome.outcome === 'error') {
            monitor.record({
              layer: 'L3',
              level: 'error',
              component: 'agent-runtime',
              name: 'session_goal_wake.failed',
              message: outcome.message ?? 'goal wake failed'
            } as Parameters<typeof monitor.record>[0]);
          }
        }
      } catch (error) {
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'agent-runtime',
          name: 'session_goal_wake.tick_failed',
          message: error instanceof Error ? error.message : 'goal wake tick failed'
        });
      }
    }
    // US11: delegation convergence — one bounded scan of sessions with
    // active delegations, then per session the DC06 pass. The pump itself is
    // fault-isolated per session; this guard only catches the scan.
    if (d.sessionDelegationPump) {
      try {
        await d.sessionDelegationPump.pump();
      } catch (error) {
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'agent-runtime',
          name: 'session_delegation_pump.tick_failed',
          message: error instanceof Error ? error.message : 'session delegation pump tick failed'
        });
      }
    }
    // EC-06b: the remote delegation TARGET's crash windows — received orders
    // whose admission died with a process, and accepted/canceling rows whose
    // terminal facts have not converged yet. Bounded scan, bounded per-tenant
    // recovery, failures logged inside the pass.
    if (d.sessionDelegationTargetRecovery) {
      try {
        await d.sessionDelegationTargetRecovery();
      } catch (error) {
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'agent-runtime',
          name: 'delegation_target.tick_failed',
          message: error instanceof Error ? error.message : 'delegation target recovery tick failed'
        });
      }
    }
    if (d.sessionDocumentRepair) {
      try {
        await d.sessionDocumentRepair();
      } catch (error) {
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'session',
          name: 'document_versions.repair_failed',
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
    if (d.sessionDeliveryRecovery) {
      try {
        await d.sessionDeliveryRecovery.recoverPending();
      } catch (error) {
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'session',
          name: 'delivery.recovery_failed',
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
    if (d.sessionSurfaceRecovery) {
      try {
        for (const action of await d.sessionSurfaceRecovery.recoverPending()) {
          if (action.error)
            monitor.record({
              layer: 'L3',
              level: 'error',
              component: 'agent-runtime',
              name: 'session_surface.recovery_failed',
              message: action.error
            });
        }
      } catch (error) {
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'agent-runtime',
          name: 'session_surface.recovery_scan_failed',
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
  };
  let sessionPumpRunning = false;
  let sessionPumpAgain = false;
  let sessionPumpSettled: Promise<void> = Promise.resolve();
  const kickSessionLane = (): void => {
    if (d.pumpClosing) return;
    if (sessionPumpRunning) {
      sessionPumpAgain = true;
      return;
    }
    sessionPumpRunning = true;
    sessionPumpSettled = (async () => {
      try {
        do {
          sessionPumpAgain = false;
          await sessionPass();
        } while (sessionPumpAgain && !d.pumpClosing);
      } finally {
        sessionPumpRunning = false;
        // Session convergence may admit work after the concurrent claim scan.
        // Wake only dispatch, so the two lanes do not continuously wake each other.
        kickRunLane();
      }
    })();
  };
  Object.defineProperty(d, 'kickSessionLane', {
    value: kickSessionLane,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const kickRunLane = (): void => {
    if (d.pumpClosing) return;
    if (d.pumpRunning) {
      d.pumpAgain = true;
      return;
    }
    d.pumpRunning = true;
    d.pumpSettled = (async () => {
      try {
        do {
          d.pumpAgain = false;
          await runPass();
        } while (d.pumpAgain);
      } finally {
        d.pumpRunning = false;
      }
    })();
  };
  const kickExecution = (): void => {
    if (d.pumpClosing) return;
    kickSessionLane();
    kickRunLane();
  };
  Object.defineProperty(d, 'kickExecution', {
    value: kickExecution,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const tickMs = Math.max(5_000, Math.floor(config.runtime.leaseTtlMs / 2));
  const dispatcher = setInterval(kickExecution, tickMs);
  dispatcher.unref();
  startupCleanup.borrow('agent-dispatch-tick', async () => {
    d.pumpClosing = true;
    clearInterval(dispatcher);
    await Promise.all([service.quiesce(), d.pumpSettled, sessionPumpSettled]);
  });
  // Resume durable work as soon as the application is ready. Waiting for the
  // lease-renewal interval leaves terminal projection repairs idle after restart.
  app.addHook('onReady', async () => {
    kickExecution();
    d.reconcileStandardTransitions?.();
  });
  let automation: AutomationHost | null = null;
  let automationFiber: Fiber | null = null;
  if (automationProvider && pool && d.executionBinding && agentLifecycle) {
    if (!runtimePluginControls) throw new Error('automation_controls_unavailable');
    const signalReader = pgAutomationSignalReader(pool);
    const signals = automationSignals(signalReader, 'pg', (actor) =>
      pgAutomationOwner(pool, actor.tenantId, actor.userId)
    );
    const ownerReview = ownerReviewAutomation(signalReader, signals);
    const notify = notifications ? automationRunNotifier(notifications) : null;
    automationFiber = await composition.mount(
      automationProvider.registration(
        {
          authorize: createAutomationAccess({
            lifecycle: agentLifecycle,
            resolver: d.executionBinding,
            workspaceId: config.runtime.workspaceId
          }).checkExecution,
          store: pgAutomationStore(pool),
          // 2026-11 自动化设计「完成后通知」: PG deployments notify through the
          // shared NotificationService; the sink is best-effort by contract.
          ...(notify
            ? {
                onRunSettled: async (settled) => {
                  if (await ownerReview.allowNotification(settled)) await notify(settled);
                }
              }
            : {}),
          execution: new NativeAutomationExecution({
            ...ownerReview,
            sessionEntry: () => boundSessionEntryRef.current,
            records: new SqlAutomationExecutionRecords(postgresEngine(pool, { detached: true })),
            ledger: runStore,
            runs: service,
            graphRuns: d.workflowRunsHost?.runs ?? null,
            resolver: d.executionBinding,
            lifecycle: agentLifecycle,
            workspaceId: scope.workspaceId,
            onAdmitted: kickExecution,
            onProjected: kickExecution,
            // B08 (R09.2): automation runs admitted by the API route through
            // the same sealed-composition authority as every other entry.
            ...(apiRouteRun ? { routeRun: apiRouteRun } : {})
          }),
          onError: (error) =>
            app.log.error(
              { err: error },
              'Automation pass failed; durable work remains recoverable'
            )
        },
        runtimePluginControls
      )
    );
    automation = runtime.context.automation;
    if (coreMemory) await runtime.context.plugin(memoryChangeSourcePlugin(() => coreMemory.core));
    await runtime.context.plugin(signals.plugin);
    startupCleanup.borrow('automation', () => runtime.context.get('automation')?.close());
  }

  // Knowledge ingestion lifecycle polling now belongs to the builtin
  // knowledge plugin: its interval is disposed with the owning Cordis fiber.
  // Trace rolling archiver (追踪板块): completed traces older than
  // hotRetentionDays move to object storage on a steady tick; archiving stays
  // off when traces.archive is null. A durable PG + idempotent-object worker:
  // shutdown stops ticking and the next process's passes converge (ledger
  // ON CONFLICT + deterministic keys). The in-flight guard keeps ticks from
  // overlapping when a pass runs long.
  const tracePool = pool;
  let traceArchivePass: Promise<unknown> | undefined;
  let artifactGcPass: Promise<unknown> | undefined;
  const artifactGcTick = artifacts
    ? setInterval(() => {
        if (artifactGcPass) return;
        artifactGcPass = artifacts
          .collectGarbage({ limit: 100 })
          .then((report) =>
            monitor.record({
              layer: 'L5',
              level: 'info',
              component: 'artifacts',
              name: 'artifacts.gc_pass',
              message: JSON.stringify(report)
            })
          )
          .catch((error) =>
            monitor.record({
              layer: 'L5',
              level: 'error',
              component: 'artifacts',
              name: 'artifacts.gc_failed',
              message: String(error)
            })
          )
          .finally(() => {
            artifactGcPass = undefined;
          });
      }, 60_000)
    : null;
  artifactGcTick?.unref();
  if (artifactGcTick)
    startupCleanup.borrow('artifact-gc-tick', async () => {
      clearInterval(artifactGcTick);
      await artifactGcPass;
      await artifacts?.close();
    });
  const traceArchiveTick =
    tracePool && config.traces.archive
      ? setInterval(() => {
          if (traceArchivePass) return;
          const archiveError = (error: unknown) =>
            monitor.record({
              layer: 'L5',
              level: 'error',
              component: 'traces',
              name: 'traces.archive_failed',
              message: error instanceof Error ? error.message : 'trace archive pass failed'
            });
          traceArchivePass = archiveDueTraceTenants(
            {
              pool: tracePool,
              store: traceObjectStore,
              hotRetentionDays: config.traces.hotRetentionDays
            },
            (report) => {
              if (report.deleted > 0 || report.scanned > 0) {
                monitor.record({
                  layer: 'L5',
                  level: report.reconciled ? 'info' : 'error',
                  component: 'traces',
                  name: report.reconciled ? 'traces.archive_pass' : 'traces.archive_unreconciled',
                  message: `trace archive pass: scanned=${report.scanned} archived=${report.deleted} bytes=${report.bytes} reconciled=${report.reconciled}`
                });
              }
            },
            archiveError
          )
            .catch(archiveError)
            .finally(() => {
              traceArchivePass = undefined;
            });
        }, config.traces.archiveIntervalMinutes * 60_000)
      : null;
  traceArchiveTick?.unref();
  if (traceArchiveTick)
    startupCleanup.borrow('trace-archive-tick', async () => {
      clearInterval(traceArchiveTick);
      await traceArchivePass;
    });
  const personalSpaceCleanup = pool
    ? new PersonalSpaceCleanup(pool, blobStore, traceObjectStore)
    : null;
  let cleanupPass = Promise.resolve();
  const cleanupTick = personalSpaceCleanup
    ? setInterval(() => {
        cleanupPass = cleanupPass
          .then(() => personalSpaceCleanup.runOnce())
          .catch((error: unknown) => {
            app.log.warn(
              { component: 'personal-space-cleanup', err: error },
              'Personal-space byte cleanup remains pending'
            );
          });
      }, 30000)
    : null;
  cleanupTick?.unref();
  if (cleanupTick)
    startupCleanup.borrow('personal-space-cleanup-tick', async () => {
      clearInterval(cleanupTick);
      await cleanupPass;
    });
  // T8 快照清理: hourly PG sweep of unreferenced debug snapshots past the
  // admission window. Referenced snapshots (audit trail, recovery, sealed run
  // bindings) are retained by the sweep's own predicate; failures retain
  // everything and retry on the next tick.
  const debugSnapshotSweep =
    pool && agentPlatformStore
      ? new DebugSnapshotSweep(pool, agentPlatformStore, {
          log: (error) =>
            app.log.warn(
              { component: 'debug-snapshot-sweep', err: error },
              'Debug snapshot sweep pass failed'
            )
        })
      : null;
  let debugSweepPass = Promise.resolve();
  const debugSweepTick = debugSnapshotSweep
    ? setInterval(() => {
        debugSweepPass = debugSweepPass
          .then(async () => {
            await debugSnapshotSweep.runOnce();
          })
          .catch(() => undefined);
      }, 3_600_000)
    : null;
  debugSweepTick?.unref();
  if (debugSweepTick)
    startupCleanup.borrow('debug-snapshot-sweep-tick', async () => {
      clearInterval(debugSweepTick);
      await debugSweepPass;
    });
  app.decorateRequest('sessionPrincipal', null);
  app.decorateRequest('accountPrincipal', null);
  app.decorateRequest('resourceActors', null);
  registerManagedAuthMode(app);
  for (const warning of configurationDeprecations(config)) app.log.warn(warning);
  // Late-bound by the interaction-node composition far below (browserUse):
  // the node authority does not exist yet at this point of assembly, and a
  // no-browserUse deployment leaves this null — blocking a device then has
  // no paired credentials to revoke. See revokePairedNodesOfDevice.
  let blockedDeviceNodeRevoker:
    ((input: { accountId: string; deviceKeyHash: string }) => Promise<unknown>) | null = null;
  const loginDevices = pool
    ? registerLoginDevices(
        app,
        pool,
        {
          name: config.identity.cookieName,
          secure: config.identity.cookieSecure,
          trustedProxyAddresses: config.server.trustedProxyAddresses
        },
        {
          onDeviceBlocked: async (input) => {
            await blockedDeviceNodeRevoker?.(input);
          }
        }
      )
    : null;
  const managementStores = pool
    ? await managementStorage(
        { engine: 'postgresql', pool },
        { usageLabels: catalogUsageLabels(() => catalogStore) }
      )
    : null;
  const plugins = identityEngine && managementPlugins(identityEngine, config.consolePlugins);
  const managementSessionService =
    identityEngine && roleDirectory && plugins
      ? createAccountManagementSessions(identityEngine, roleDirectory, plugins.consoles)
      : null;
  const { accountIdentity, hasTenantPermission, identity, secretsBox } = d;
  const platformPermits = async (userId: string, permission: string) =>
    Boolean(
      d.resourceAuthorization &&
      (
        await d.resourceAuthorization.authorize({
          subjectId: userId,
          scope: { kind: 'platform' },
          permission
        })
      ).allowed
    );
  const management: HostManagement<
    AccountAuthentication,
    ManagementTx<NonNullable<typeof managementStores>>
  > | null =
    pool && identity && accountIdentity && managementSessionService && managementStores && plugins
      ? {
          stores: managementStores,
          sessions: managementSessionService,
          releases: plugins.releases,
          tagPermits: ({ tenantId, userId, permission }) =>
            hasTenantPermission({ id: userId, tenantId }, permission),
          usage: {
            resolveActor: (request) => request.sessionPrincipal?.user ?? null,
            authorize: hasTenantPermission,
            authorizePlatform: async (userId) => {
              const scope = managementRequestContext.getStore()?.scope;
              return (
                !!scope &&
                scope.tenantId === '' &&
                scope.userId === userId &&
                (await platformPermits(userId, 'tenant.manage'))
              );
            }
          },
          orgSyncProvider: async (tenantId, provider) => {
            if (!secretsBox || !d.directoryReader(provider)) return;
            try {
              await d.captureDirectory(tenantId, provider);
              return provider;
            } catch (error) {
              if (!(error instanceof PluginUnavailableError)) throw error;
            }
          },
          ...(secretsBox ? { loginHostSecrets: secretsBox } : {}),
          credentials: {
            resolvePrincipal: async (request) => {
              const token = readSessionToken(request.headers.cookie, config.identity.cookieName);
              return token ? accountIdentity.resolve(token) : null;
            },
            // The scope's user replaces the session user, so later hooks judge the scope's tenant.
            applyScope: async (request, scope) => {
              const user = await identity.userById(scope.userId);
              if (!user || user.status !== 'active' || user.tenantId !== scope.tenantId)
                return false;
              if (request.sessionPrincipal)
                request.sessionPrincipal = { ...request.sessionPrincipal, user };
              return true;
            }
          },
          tenants: {
            authorize: async (actor, permission) =>
              hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
            authorizePlatform: (actor, permission) => platformPermits(actor.userId, permission)
          }
        }
      : null;
  return {
    management,
    get sessionPumpSettled() {
      return sessionPumpSettled;
    },
    set sessionPumpSettled(value) {
      sessionPumpSettled = value;
    },
    kickSessionLane,
    kickExecution,
    dispatcher,
    get automation() {
      return automation;
    },
    set automation(value) {
      automation = value;
    },
    get automationFiber() {
      return automationFiber;
    },
    set automationFiber(value) {
      automationFiber = value;
    },
    get traceArchivePass() {
      return traceArchivePass;
    },
    set traceArchivePass(value) {
      traceArchivePass = value;
    },
    get artifactGcPass() {
      return artifactGcPass;
    },
    set artifactGcPass(value) {
      artifactGcPass = value;
    },
    artifactGcTick,
    traceArchiveTick,
    personalSpaceCleanup,
    get cleanupPass() {
      return cleanupPass;
    },
    set cleanupPass(value) {
      cleanupPass = value;
    },
    cleanupTick,
    get blockedDeviceNodeRevoker() {
      return blockedDeviceNodeRevoker;
    },
    set blockedDeviceNodeRevoker(value) {
      blockedDeviceNodeRevoker = value;
    },
    loginDevices,
    managementStores,
    managementSessionService
  };
}

/** @internal */
export type DispatchScope = ExecutionScope & Awaited<ReturnType<typeof composeDispatch>>;
