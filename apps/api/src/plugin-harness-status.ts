/**
 * B09/R10: unified harness lifecycle status surface.
 * Read-only projection over the 0146/0150 tables plus the installation
 * rows: desired/observed per installation, unsettled operations (pending),
 * instance association states (draining/releasing via generation state),
 * cleanup tasks (release failures), restart-required outcomes, and the
 * desired-vs-effective configuration revision difference. Diagnostics
 * never activate anything.
 *
 * R10.1: every projected field carries its fact source and observation
 * time — desired configuration is not effective configuration, and a
 * release that did not confirm is a cleanup task, never "released".
 * R10.2: cleanup tasks are tenant-scoped by their recorded trusted
 * association (0150 columns), never by resource_key parsing; platform-
 * scope tasks (tenant_id NULL) are visible only through the separately
 * authorized platform surface.
 * R10.3: host diagnostics and platform cleanup are gated by an explicit
 * per-principal authorization decision — sanitization is not authorization
 * — and the projection distinguishes durable association rows from this
 * process's live generations (a database association is not proof of a
 * live service).
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

interface InstallationRow {
  id: string;
  desired_state: string;
  observed_state: string;
  control_version: string | number;
  package_id: string;
  updated_at: Date;
}

interface PackageRow {
  id: string;
  package_key: string;
  version: string;
  /** Manifest identity the dependency lock pins (market row). */
  digest: string | null;
  /**
   * 0149: the sealed tree digest of the installed bytes — NULL means no
   * content was ever installed for this package (a market row alone).
   */
  content_digest: string | null;
}

interface OperationRow {
  operation_id: string;
  installation_id: string;
  kind: string;
  phase: string;
  result_kind: string | null;
  outcome: unknown;
  started_at: Date;
  settled_at: Date | null;
}

interface AssociationRow {
  installation_id: string;
  publication_id: string;
  generation_id: string | null;
  state: string;
  owner_fence: string;
  updated_at: Date;
}

interface RevisionRow {
  installation_id: string;
  revision: string;
  desired_at: Date | null;
  validated_at: Date | null;
  effective_at: Date | null;
}

interface CleanupTaskRow {
  resource_key: string;
  stage: string;
  last_error: string | null;
  tenant_id: string | null;
  installation_id: string | null;
  owner_id: string;
  attempts: number;
  next_attempt_at: Date;
  created_at: Date;
}

/** A live generation on THIS process — runtime fact, not a database row. */
export interface LiveGenerationFact {
  readonly generationId: string;
  readonly publicationId: string;
  readonly state: string;
  /**
   * P08/C12: the slot discipline behind the generation — 'installation' is a
   * SERVING generation (the only kind that backs a durable association row);
   * 'candidate' is prepared but not yet committed; 'retiring' keeps accepted
   * in-flight work after a committed switch. Absent = the snapshot left the
   * bootstrap's key set (transient during release).
   */
  readonly slot?: {
    readonly kind: 'default' | 'installation' | 'candidate' | 'retiring';
    readonly installationId?: string;
    readonly candidateId?: string;
  };
}

const denied = async (reply: FastifyReply): Promise<FastifyReply> =>
  reply.code(403).send({
    code: 'harness_diagnostics_forbidden',
    message: '宿主诊断和平台清理需要明确的平台可见性授权。'
  });

export interface HarnessLifecycleStatusOptions {
  pool: Pool;
  tenantIdOf: (request: FastifyRequest) => Promise<string | null> | string | null;
  /**
   * C12: sanitized host diagnostics — generation snapshots, metrics, and
   * pending-route/native-tool counts from the process's harness bootstrap.
   * Read-only; never activates anything.
   */
  diagnostics?: () => unknown;
  /**
   * R10.3: per-request authorization decision for the platform-visibility
   * surfaces (host diagnostics + platform-scope cleanup tasks). The host
   * snapshot spans every tenant this process serves, so tenant scoping
   * cannot protect it — an explicit grant on the requesting principal is
   * required. Absent = neither platform surface registers (fail-closed);
   * sanitization of the snapshot does not substitute for this check.
   */
  platformVisibility?: (request: FastifyRequest) => Promise<boolean> | boolean;
  /**
   * R10.3: this process's live generations, so the projection can mark
   * which durable association rows a live service actually backs. Absent =
   * no runtime observation is claimed (associations show fact time only).
   */
  liveGenerations?: () => readonly LiveGenerationFact[];
}

/**
 * R10.1: the projected lifecycle phase, derived only from durable facts.
 * Precedence: an unsettled operation (a transition is in flight) over a
 * runtime association transition (draining/releasing) over the last settled
 * outcome (restart-required/failed) over a live active association.
 * 'rejected' is a policy refusal, not a runtime state — it never phases.
 */
function lifecyclePhaseOf(input: {
  pending: readonly OperationRow[];
  association: AssociationRow | undefined;
  restartRequired: boolean;
  failed: boolean;
}): 'pending' | 'draining' | 'releasing' | 'restart-required' | 'failed' | 'active' | null {
  if (input.pending.length > 0) return 'pending';
  if (input.association) {
    if (input.association.state === 'draining') return 'draining';
    if (input.association.state === 'releasing') return 'releasing';
  }
  if (input.restartRequired) return 'restart-required';
  if (input.failed) return 'failed';
  if (input.association?.state === 'active') return 'active';
  return null;
}

export function registerHarnessLifecycleStatusRoutes(
  app: FastifyInstance,
  options: HarnessLifecycleStatusOptions
): void {
  app.get('/api/v1/plugin-harness/lifecycle-status', async (request, reply) => {
    const tenantId = await options.tenantIdOf(request);
    if (!tenantId)
      return reply
        .code(403)
        .send({ error: { code: 'plugin_read_denied', message: '需要当前企业的插件读取权限。' } });
    const factsAsOf = new Date();
    const [installations, operations, associations, revisions, cleanups] = await Promise.all([
      options.pool.query<InstallationRow>(
        `SELECT i.id, i.desired_state, i.observed_state, i.control_version, i.package_id, i.updated_at
         FROM plugin_installations i
         JOIN plugin_packages p ON p.id = i.package_id
         WHERE i.tenant_id = $1 ORDER BY i.updated_at DESC LIMIT 200`,
        [tenantId]
      ),
      options.pool.query<OperationRow>(
        `SELECT m.operation_id, m.installation_id, m.kind, m.phase, m.result_kind, m.outcome, m.started_at, m.settled_at
         FROM plugin_management_operations m
         JOIN plugin_installations i ON i.id = m.installation_id
         WHERE i.tenant_id = $1
         ORDER BY m.started_at DESC LIMIT 100`,
        [tenantId]
      ),
      options.pool.query<AssociationRow>(
        `SELECT a.installation_id, a.publication_id, a.generation_id, a.state, a.owner_fence, a.updated_at
         FROM plugin_instance_associations a
         JOIN plugin_installations i ON i.id = a.installation_id
         WHERE i.tenant_id = $1 AND a.state <> 'released'
         ORDER BY a.updated_at DESC LIMIT 100`,
        [tenantId]
      ),
      options.pool.query<RevisionRow>(
        `SELECT r.installation_id, r.revision, r.desired_at, r.validated_at, r.effective_at
         FROM plugin_configuration_revisions r
         JOIN plugin_installations i ON i.id = r.installation_id
         WHERE i.tenant_id = $1
         ORDER BY r.created_at DESC LIMIT 200`,
        [tenantId]
      ),
      // R10.2: tenant association recorded at cleanup-record time (0150) —
      // the trusted filter itself, never frontend filtering or resource_key
      // string parsing. Platform-scope rows (tenant_id NULL) are invisible
      // here by construction.
      options.pool.query<CleanupTaskRow>(
        `SELECT c.resource_key, c.stage, c.last_error, c.tenant_id, c.installation_id,
                c.owner_id, c.attempts, c.next_attempt_at, c.created_at
         FROM plugin_cleanup_tasks c
         WHERE c.completed_at IS NULL AND c.tenant_id = $1
         ORDER BY c.created_at DESC LIMIT 100`,
        [tenantId]
      )
    ]);
    const packages = await options.pool.query<PackageRow>(
      `SELECT id, package_key, version, digest, content_digest FROM plugin_packages WHERE tenant_id = $1`,
      [tenantId]
    );
    const packageOf = new Map(packages.rows.map((row) => [row.id, row]));
    const latestRevision = new Map<string, RevisionRow>();
    for (const row of revisions.rows)
      if (!latestRevision.has(row.installation_id)) latestRevision.set(row.installation_id, row);
    const associationOf = new Map<string, AssociationRow>();
    for (const row of associations.rows)
      if (!associationOf.has(row.installation_id)) associationOf.set(row.installation_id, row);
    const unsettledOf = new Map<string, OperationRow[]>();
    for (const row of operations.rows) {
      if (row.settled_at !== null) continue;
      const list = unsettledOf.get(row.installation_id) ?? [];
      list.push(row);
      unsettledOf.set(row.installation_id, list);
    }
    const restartRequiredOf = new Map<string, OperationRow>();
    const failedOf = new Map<string, OperationRow>();
    const settledInstallations = new Set<string>();
    for (const row of operations.rows) {
      if (
        row.settled_at === null ||
        row.result_kind === 'rejected' ||
        settledInstallations.has(row.installation_id)
      )
        continue;
      settledInstallations.add(row.installation_id);
      if (row.result_kind === 'restart-required') restartRequiredOf.set(row.installation_id, row);
      if (row.result_kind === 'failed') failedOf.set(row.installation_id, row);
    }
    // R10.3: runtime observation is THIS process's live generation set — a
    // durable association row alone never proves a live service backs it.
    // P08: only a SERVING slot (kind 'installation' for THIS installation)
    // backs an association; a candidate or retiring generation on the same
    // process never does.
    const live = options.liveGenerations ? options.liveGenerations() : [];
    const servingIds = new Set(
      associations.rows.map((row) => JSON.stringify([row.installation_id, row.generation_id]))
    );
    const liveGenerationIds = new Set(
      live
        .filter(
          (generation) =>
            generation.slot?.kind === 'installation' &&
            servingIds.has(
              JSON.stringify([generation.slot.installationId, generation.generationId])
            )
        )
        .map((generation) => generation.generationId)
    );
    const runtimeObservedAt = options.liveGenerations ? factsAsOf.toISOString() : null;
    return {
      factsAsOf: factsAsOf.toISOString(),
      runtimeObservation: {
        // Null = this deployment reports no live-generation observation and
        // every association below is a database fact only.
        observedAt: runtimeObservedAt,
        liveGenerationCount: liveGenerationIds.size
      },
      installations: installations.rows.map((row) => {
        const revision = latestRevision.get(row.id);
        const association = associationOf.get(row.id);
        const pending = unsettledOf.get(row.id) ?? [];
        return {
          installationId: row.id,
          packageKey: packageOf.get(row.package_id)?.package_key ?? '(unknown)',
          packageVersion: packageOf.get(row.package_id)?.version ?? '(unknown)',
          // C12.5: code/config source and content version — the market
          // identity (digest) never substitutes for the installed content
          // identity (content_digest). NULL contentDigest = no sealed bytes:
          // market-installed is NOT actually-runnable, whatever the row says.
          marketDigest: packageOf.get(row.package_id)?.digest ?? null,
          contentDigest: packageOf.get(row.package_id)?.content_digest ?? null,
          desiredState: row.desired_state,
          observedState: row.observed_state,
          controlVersion: Number(row.control_version),
          updatedAt: row.updated_at.toISOString(),
          lifecyclePhase: lifecyclePhaseOf({
            pending,
            association,
            restartRequired: restartRequiredOf.has(row.id),
            failed: failedOf.has(row.id)
          }),
          lastRestartRequiredOperationId: restartRequiredOf.get(row.id)?.operation_id ?? null,
          lastFailedOperationId: failedOf.get(row.id)?.operation_id ?? null,
          pendingOperations: pending.map((operation) => ({
            operationId: operation.operation_id,
            kind: operation.kind,
            phase: operation.phase,
            startedAt: operation.started_at.toISOString()
          })),
          ...(association
            ? {
                generation: {
                  publicationId: association.publication_id,
                  generationId: association.generation_id,
                  state: association.state,
                  ownerFence: association.owner_fence,
                  // Durable fact time — when the association row last changed.
                  factUpdatedAt: association.updated_at.toISOString(),
                  // R10.3: whether a live generation on THIS process backs
                  // the row; false is not an error (another process may own
                  // it) but the row must not be read as a live service.
                  observedOnThisProcess:
                    association.generation_id !== null &&
                    liveGenerationIds.has(association.generation_id)
                }
              }
            : {}),
          ...(revision
            ? {
                configuration: {
                  revisionId: revision.revision,
                  desired: revision.desired_at !== null,
                  effective: revision.effective_at !== null,
                  differs: revision.desired_at !== null && revision.effective_at === null,
                  // R10.1: the fact timestamps behind desired/effective —
                  // desired-at is not effective-at.
                  desiredAt: revision.desired_at?.toISOString() ?? null,
                  validatedAt: revision.validated_at?.toISOString() ?? null,
                  effectiveAt: revision.effective_at?.toISOString() ?? null
                }
              }
            : {})
        };
      }),
      cleanupTasks: cleanups.rows.map((row) => ({
        resource_key: row.resource_key,
        stage: row.stage,
        last_error: row.last_error,
        installationId: row.installation_id,
        attempts: row.attempts,
        nextAttemptAt: row.next_attempt_at.toISOString(),
        createdAt: row.created_at.toISOString()
      })),
      restartRequired: [...restartRequiredOf.values()].map((row) => ({
        operationId: row.operation_id,
        installationId: row.installation_id,
        outcome: row.outcome
      }))
    };
  });
  if (options.diagnostics && options.platformVisibility) {
    const diagnostics = options.diagnostics;
    const platformVisibility = options.platformVisibility;
    // R10.3: the host snapshot is process-level and spans every tenant this
    // process serves — an explicit per-principal grant decides visibility
    // (sanitization alone is not authorization). 403, never a silent
    // narrower payload.
    app.get('/api/v1/plugin-harness/diagnostics', async (request, reply) => {
      if (!(await platformVisibility(request))) return denied(reply);
      return {
        takenAt: new Date().toISOString(),
        host: diagnostics()
      };
    });
    // R10.2: platform-scope cleanup (tenant_id NULL — process/package-store
    // resources with no trusted tenant association) under its own
    // authorization scope; tenant queries can never return these rows.
    app.get('/api/v1/plugin-harness/platform-cleanup-tasks', async (request, reply) => {
      if (!(await platformVisibility(request))) return denied(reply);
      const rows = await options.pool.query<CleanupTaskRow>(
        `SELECT c.resource_key, c.stage, c.last_error, c.tenant_id, c.installation_id,
                c.owner_id, c.attempts, c.next_attempt_at, c.created_at
         FROM plugin_cleanup_tasks c
         WHERE c.completed_at IS NULL AND c.tenant_id IS NULL
         ORDER BY c.created_at DESC LIMIT 100`
      );
      return {
        factsAsOf: new Date().toISOString(),
        scope: 'platform',
        tasks: rows.rows.map((row) => ({
          resource_key: row.resource_key,
          stage: row.stage,
          last_error: row.last_error,
          ownerId: row.owner_id,
          attempts: row.attempts,
          nextAttemptAt: row.next_attempt_at.toISOString(),
          createdAt: row.created_at.toISOString()
        }))
      };
    });
    // P08/C12: the composition owner/lease projection — every holder of a
    // published composition (role, fence, owner state, lease) plus the head
    // each scope actually serves. Read-only durable facts from the SAME
    // tables claim/ready/publish guard; the lease-expiry observation is
    // computed by the DATABASE clock (now()) because that is the clock the
    // owner CAS itself uses — an app-server timestamp could disagree with
    // the authority's verdict. Platform-gated: owners and heads span every
    // tenant this deployment serves.
    app.get('/api/v1/plugin-harness/composition-owners', async (request, reply) => {
      if (!(await platformVisibility(request))) return denied(reply);
      const [owners, heads] = await Promise.all([
        options.pool.query<{
          scope: string;
          publication_id: string;
          owner_id: string;
          role: string;
          fence: string | number;
          state: string;
          lease_expires_at: Date;
          lease_expired: boolean;
          acquired_at: Date;
          released_at: Date | null;
        }>(
          `SELECT scope, publication_id, owner_id, role, fence, state,
                  lease_expires_at, lease_expires_at <= now() AS lease_expired,
                  acquired_at, released_at
           FROM plugin_composition_owners
           WHERE state <> 'released'
           ORDER BY scope, publication_id, owner_id LIMIT 200`
        ),
        options.pool.query<{
          scope: string;
          generation: string | number;
          publication_id: string | null;
          updated_at: Date;
        }>(
          `SELECT scope, generation, publication_id, updated_at
           FROM plugin_composition_heads ORDER BY scope LIMIT 100`
        )
      ]);
      return {
        factsAsOf: new Date().toISOString(),
        scope: 'platform',
        heads: heads.rows.map((row) => ({
          scope: row.scope,
          generation: Number(row.generation),
          publicationId: row.publication_id,
          updatedAt: row.updated_at.toISOString()
        })),
        owners: owners.rows.map((row) => ({
          scope: row.scope,
          publicationId: row.publication_id,
          ownerId: row.owner_id,
          role: row.role,
          fence: Number(row.fence),
          state: row.state,
          leaseExpiresAt: row.lease_expires_at.toISOString(),
          // The database clock's verdict on the lease — the same clock the
          // claim CAS uses, so this flag matches what admission actually
          // enforces (never an app-server second opinion).
          leaseExpired: row.lease_expired,
          acquiredAt: row.acquired_at.toISOString(),
          releasedAt: row.released_at?.toISOString() ?? null
        }))
      };
    });
  }
}
