/**
 * Cloud-exit host facade (EC-05 / S14).
 *
 * The planner in `exit-plan.ts` is pure; this facade is the only place that
 * gathers its facts. It reads:
 *
 *   - the resources in scope, with their authority and governance, from the
 *     owner of those facts (A02 for account/enterprise policy);
 *   - running work per resource from the execution ledger — `null` when
 *     the ledger cannot answer, which blocks the exit instead of being read as
 *     "zero running work";
 *   - handoff records per resource from the EC-05c store;
 *   - unsettled pending intents from the sync state.
 *
 * Nothing here deletes, exports or seals anything: the plan only describes.
 * A01 exposes it through the API; A05 renders it. The plan is tenant-scoped,
 * so a caller from one tenant can never see another tenant's resources.
 */

import type { HandoffRecord, HandoffStore } from './handoff.js';
import { buildCloudExitPlan, type CloudExitPlan, type ExitResourceInput } from './exit-plan.js';
import { unknownDocumentBoundary, type ExitDocumentBoundary } from './exit-resources.js';
import type { SyncResourceKind, SyncStateStore } from './types.js';

/** Facts owned by other authorities; A03 only consumes them. */
export interface CloudExitFactsPort {
  /** Every resource the caller may exit. Never widened by this module. */
  listResources(tenantId: string): Promise<readonly ExitResourceInput[]>;
  /**
   * Running executions for one resource. `null` means the ledger could
   * not be read; the plan then blocks instead of assuming no work is running.
   */
  runningWork(
    tenantId: string,
    resourceKind: SyncResourceKind,
    resourceId: string
  ): Promise<number | null>;
  /**
   * The cloud document domain as a boundary fact (composite identity keeps it
   * out of `listResources()`). Absent = this host supplies no projection: the
   * facade reports unknown, never zero.
   */
  documentBoundary?(tenantId: string): Promise<ExitDocumentBoundary>;
}

export interface CloudExitServiceOptions {
  /** Only cursor/intent state is read. */
  readonly state: Pick<SyncStateStore, 'listOpenIntents'>;
  readonly handoffs: Pick<HandoffStore, 'listByResource'>;
  readonly facts: CloudExitFactsPort;
  /** Pending-intent scan bound; a truncated scan must not hide a blocker. */
  readonly intentLimit?: number;
  readonly now?: () => Date;
}

export class CloudExitService {
  private readonly intentLimit: number;
  private readonly now: () => Date;

  constructor(private readonly options: CloudExitServiceOptions) {
    this.intentLimit = options.intentLimit ?? 1000;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Builds the plan the operator must review before anything is removed.
   * Rejects rather than returning a partial plan when the facts cannot be
   * read: an unreadable fact is not a clean exit.
   */
  async plan(tenantId: string): Promise<CloudExitPlan> {
    const listed = await this.options.facts.listResources(tenantId);
    const resources: ExitResourceInput[] = [];
    for (const resource of listed)
      resources.push(
        resource.runningWork !== undefined
          ? resource
          : {
              ...resource,
              runningWork: await this.options.facts.runningWork(
                tenantId,
                resource.resourceKind,
                resource.resourceId
              )
            }
      );

    const handoffs = new Map<string, HandoffRecord>();
    for (const resource of resources)
      for (const record of await this.options.handoffs.listByResource(
        tenantId,
        resource.resourceKind,
        resource.resourceId
      ))
        handoffs.set(record.transferId, record);

    const pendingIntents = await this.options.state.listOpenIntents(tenantId, this.intentLimit);

    return buildCloudExitPlan({
      tenantId,
      generatedAt: this.now().toISOString(),
      resources,
      pendingIntents,
      handoffs: [...handoffs.values()]
    });
  }

  /**
   * Boundary facts the transport renders BESIDE the plan. They stay out of the
   * plan body on purpose: the plan's digest is over the enumerated resources,
   * and a composition fact must not change that digest. An absent port is the
   * unknown boundary (never zero), which review must treat as unaccounted.
   */
  documentBoundary(tenantId: string): Promise<ExitDocumentBoundary> {
    return this.options.facts.documentBoundary
      ? this.options.facts.documentBoundary(tenantId)
      : Promise.resolve(unknownDocumentBoundary());
  }
}
