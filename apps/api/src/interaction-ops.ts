/**
 * Interaction operations face (WP12 step 5 运维页) — the tenant operator's
 * server surface behind the admin console page:
 *
 *   GET /api/v1/interactions/ops/status
 *
 * Shows, for the CALLER'S tenant (never cross-tenant): exact per-status
 * resource counts and per-state operation counts, the 权限归属 view (which
 * account holds which live resource), the node capacity truth (live vs cap,
 * quarantined rows counted — a leaked session must block work, not buy
 * capacity), the last recovery sweep/reap facts this process retained, and
 * the recent interaction diagnostic events.
 *
 * Authorization is two-gated like every other interaction route: the session
 * must resolve an authoritative account (AGENTS.md accountId 边界), and the
 * caller's user needs `sandbox.read` (read sandbox/interaction runtime
 * state — the same directory permission the tenant ops family uses).
 * Aggregates are exact GROUP BY counts, never bounded samples dressed up as
 * totals; the sweep facts are in-process retention (a restart honestly
 * resets them to "not yet run").
 */

import type { FastifyInstance } from 'fastify';
import type { RuntimeEvent } from '@keeco/contracts';
import type { RecoveryReport, ReapReport } from '@keeco/interaction-runtime';
import type { InteractionStore, ResourceStatus } from '@keeco/interaction-runtime';
import { CAPACITY_OCCUPYING_STATUSES } from '@keeco/browser-use';

/** Live-for-attribution statuses: everything that is not provably finished. */
const NON_CLOSED_STATUSES: readonly ResourceStatus[] = [
  'provisioning',
  'ready',
  'active',
  'draining',
  'unavailable',
  'quarantined'
];

const LIVE_LIST_LIMIT = 50;
const EVENT_LIMIT = 20;
const EVENT_COMPONENT = 'interaction';

export interface InteractionOpsHealthConfig {
  readonly sweepEnabled: boolean;
  readonly intervalMs?: number;
  readonly orphanGraceMs?: number;
  readonly providerComposed: boolean;
}

/**
 * In-process retention of the last sweep facts. The sweep owns
 * the writes (scan/reap/failure); the ops route owns the reads. Retention is
 * memory by design — the ledger stays the only authority; after a restart
 * the honest answer is "no sweep has run in this process yet".
 */
export class InteractionOpsHealth {
  private readonly config: InteractionOpsHealthConfig;
  private lastScan: { at: string; report: RecoveryReport } | null = null;
  private lastReap: { at: string; report: ReapReport } | null = null;
  private lastFailure: { at: string; message: string } | null = null;

  constructor(config: InteractionOpsHealthConfig) {
    this.config = config;
  }

  recordScan(report: RecoveryReport, at: Date): void {
    this.lastScan = { at: at.toISOString(), report };
  }

  recordReap(report: ReapReport, at: Date): void {
    this.lastReap = { at: at.toISOString(), report };
  }

  recordFailure(message: string, at: Date): void {
    this.lastFailure = { at: at.toISOString(), message: message.slice(0, 300) };
  }

  snapshot() {
    return {
      sweepEnabled: this.config.sweepEnabled,
      ...(this.config.intervalMs === undefined ? {} : { intervalMs: this.config.intervalMs }),
      ...(this.config.orphanGraceMs === undefined
        ? {}
        : { orphanGraceMs: this.config.orphanGraceMs }),
      providerComposed: this.config.providerComposed,
      lastScanAt: this.lastScan?.at ?? null,
      lastScan: this.lastScan
        ? {
            expiredLeases: this.lastScan.report.expiredLeases.length,
            quiescentPendingSurfaces: this.lastScan.report.quiescentPendingSurfaces.length,
            archivedOperations: this.lastScan.report.archivedOperations.length,
            unknownOperations: this.lastScan.report.unknownOperations.length,
            settledFromJournal: this.lastScan.report.settledFromJournal.length
          }
        : null,
      lastReapAt: this.lastReap?.at ?? null,
      lastReap: this.lastReap
        ? {
            candidates: this.lastReap.report.candidates,
            reaped: this.lastReap.report.reaped.length,
            quarantined: this.lastReap.report.reaped.filter(
              (entry) => entry.outcome === 'quarantined'
            ).length,
            skipped: this.lastReap.report.skipped
          }
        : null,
      lastFailure: this.lastFailure
    };
  }
}

export interface InteractionOpsOptions {
  readonly store: InteractionStore;
  readonly health: InteractionOpsHealth;
  /** The composed local node's capacity truth (WP12 step 5 limit). */
  readonly node: { nodeId: string; maxLive: number };
  /** Directory authorization — composition binds `sandbox.read`. */
  readonly authorize: (user: { id: string; tenantId: string }) => Promise<boolean>;
  /** Recent diagnostic events; composition passes the monitor ring. */
  readonly events: () => readonly RuntimeEvent[];
}

export function registerInteractionOpsRoutes(app: FastifyInstance, options: InteractionOpsOptions) {
  app.get('/api/v1/interactions/ops/status', async (request, reply) => {
    const principal = request.sessionPrincipal;
    if (!principal?.accountId)
      return reply.code(403).send({
        error: {
          code: 'account_resolution_required',
          message: '会话未能解析到权威账号（accountId）。'
        }
      });
    const user = { id: principal.user.id, tenantId: principal.user.tenantId };
    if (!(await options.authorize(user)))
      return reply.code(403).send({
        error: {
          code: 'permission_required',
          message: '需要 sandbox.read 权限查看交互运维状态。'
        }
      });

    const tenantId = user.tenantId;
    const [statusCounts, operationCounts, liveList, liveOnNode, events] = await Promise.all([
      options.store.resourceStatusCountsByTenant(tenantId),
      options.store.operationStateCountsByTenant(tenantId),
      options.store.listResourcesByTenant(tenantId, {
        statuses: NON_CLOSED_STATUSES,
        limit: LIVE_LIST_LIMIT
      }),
      options.store.countResourcesByNode(options.node.nodeId, CAPACITY_OCCUPYING_STATUSES),
      Promise.resolve(options.events())
    ]);

    // The sweep and monitor are shared by the entire host. Their raw messages
    // can contain another tenant's identifiers and private filesystem paths.
    const snapshot = options.health.snapshot();
    const visibleIds = new Set(liveList.map((resource) => resource.id));
    return reply.code(200).send({
      sweep: {
        ...snapshot,
        lastReap: snapshot.lastReap && {
          ...snapshot.lastReap,
          skipped: snapshot.lastReap.skipped.filter((entry) => visibleIds.has(entry.resourceId))
        },
        lastFailure: snapshot.lastFailure && {
          at: snapshot.lastFailure.at,
          message: '节点恢复清扫失败。'
        }
      },
      capacity: {
        nodeId: options.node.nodeId,
        maxLive: options.node.maxLive,
        live: liveOnNode,
        // Same statuses the open boundary counts — one vocabulary, no drift.
        countedStatuses: CAPACITY_OCCUPYING_STATUSES
      },
      resources: {
        counts: statusCounts,
        live: liveList.map((resource) => ({
          resourceId: resource.id,
          kind: resource.kind,
          status: resource.status,
          statusReason: resource.statusReason,
          ownerAccountId: resource.ownerSubjectId,
          workspaceId: resource.scope.workspaceId,
          createdAt: resource.createdAt,
          updatedAt: resource.updatedAt
        }))
      },
      operations: { counts: operationCounts },
      events: events
        .filter(
          (event) =>
            event.component === EVENT_COMPONENT &&
            ['resource.reaped', 'recovery.sweep_failed'].includes(event.name)
        )
        .slice(-EVENT_LIMIT)
        .reverse()
        .map((event) => ({
          name: event.name,
          level: event.level,
          message:
            event.name === 'recovery.sweep_failed'
              ? '节点恢复清扫失败。'
              : event.level === 'error'
                ? '残留资源已隔离，仍计入节点容量。'
                : '已回收残留资源。',
          time: event.time
        }))
    });
  });
}
