/**
 * Resource exit (cloud exit / enterprise exit / stop-sync planning).
 *
 * Exit is not "delete everything": the design requires the plan to show
 * unsynced writes, running work, cloud-dependent configuration, the exact
 * export scope and the deletion plan BEFORE anything is removed, and it must
 * never silently convert an external authority into an exported copy:
 *
 *   - a resource whose authority is still the cloud needs a completed
 *     handoff first; until then the exit is blocked;
 *   - enterprise/third-party governed resources are reference-only or not
 *     exported at all — the policy source keeps them;
 *   - unsettled pending intents are blockers, never dropped;
 *   - deletion is planned, never performed by this module.
 *
 * The planner is pure: callers gather facts through their own ports.
 */

import { createHash } from 'node:crypto';
import { canonicalJson } from '../canonical-json.js';
import type { HandoffRecord } from './handoff.js';
import type { SyncPendingIntent, SyncResourceKind } from './types.js';

export type ExitAuthority = 'local' | 'cloud' | 'shared';
export type ExitGovernance = 'none' | 'external-authority' | 'restricted';
export type ExitDisposition = 'export' | 'reference-only' | 'not-exported';

export type ExitBlockerKind =
  | 'unsynced_writes'
  | 'handoff_incomplete'
  | 'handoff_not_started'
  | 'running_work'
  | 'running_work_unverified';

export interface ExitBlocker {
  readonly kind: ExitBlockerKind;
  readonly resourceKind: SyncResourceKind | null;
  readonly resourceId: string | null;
  readonly detail: string;
}

export interface ExitResourceInput {
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly authority: ExitAuthority;
  readonly governance: ExitGovernance;
  /**
   * A04-owned fact: work still executing on behalf of this resource.
   * `null` = the ledger could not answer, which blocks the exit; `undefined`
   * = the fact was not gathered, which the host facade always fills in.
   */
  readonly runningWork?: number | null;
  readonly sizeBytes?: number;
}

export interface ExitResourcePlan {
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly disposition: ExitDisposition;
  readonly requiresHandoff: boolean;
  readonly reason: string;
  readonly sizeBytes: number | null;
}

export type ExitDeletion =
  | {
      readonly resourceKind: SyncResourceKind;
      readonly resourceId: string;
      readonly action: 'delete-after-handoff';
    }
  | {
      readonly resourceKind: SyncResourceKind;
      readonly resourceId: string;
      readonly action: 'retain-server-copy';
      readonly reason: string;
    };

export interface CloudExitPlan {
  readonly planId: string;
  readonly tenantId: string;
  readonly generatedAt: string;
  readonly ready: boolean;
  readonly resources: readonly ExitResourcePlan[];
  readonly blockers: readonly ExitBlocker[];
  /** Pending intents that must be submitted or explicitly discarded. */
  readonly unsynced: readonly {
    readonly requestKey: string;
    readonly resourceId: string;
    readonly operation: 'upsert' | 'delete';
  }[];
  readonly deletion: readonly ExitDeletion[];
  readonly totals: {
    readonly export: number;
    readonly referenceOnly: number;
    readonly notExported: number;
    readonly bytes: number;
  };
}

export interface CloudExitInput {
  readonly tenantId: string;
  readonly generatedAt: string;
  readonly resources: readonly ExitResourceInput[];
  readonly pendingIntents: readonly SyncPendingIntent[];
  /** Every handoff touching this tenant; only resource-relevant ones matter. */
  readonly handoffs: readonly HandoffRecord[];
}

const sealedPhases: ReadonlySet<HandoffRecord['phase']> = new Set(['target-active', 'completed']);

export function buildCloudExitPlan(input: CloudExitInput): CloudExitPlan {
  const blockers: ExitBlocker[] = [];
  const resources: ExitResourcePlan[] = [];
  const deletion: ExitDeletion[] = [];

  const handoffFor = (kind: SyncResourceKind, id: string): HandoffRecord | undefined =>
    input.handoffs.find(
      (record) =>
        record.resourceKind === kind &&
        record.resourceId === id &&
        record.phase !== 'aborted' &&
        record.supersededBy === null
    );

  for (const resource of input.resources) {
    const handoff = handoffFor(resource.resourceKind, resource.resourceId);
    const sealed = handoff !== undefined && sealedPhases.has(handoff.phase);
    let disposition: ExitDisposition;
    let requiresHandoff: boolean;
    let reason: string;

    if (resource.governance === 'restricted') {
      disposition = 'not-exported';
      requiresHandoff = false;
      reason = 'Enterprise/third-party policy keeps this resource at its authority';
    } else if (resource.governance === 'external-authority') {
      disposition = 'reference-only';
      requiresHandoff = false;
      reason = 'External authority is referenced, never copied into the export';
    } else if (resource.authority === 'local') {
      disposition = 'export';
      requiresHandoff = false;
      reason = 'Local authority is already the export source';
    } else if (sealed) {
      disposition = 'export';
      requiresHandoff = true;
      reason = `Authority moved by sealed handoff ${handoff!.transferId}`;
    } else {
      disposition = 'export';
      requiresHandoff = true;
      reason = 'Cloud authority must be handed off before its copy is trustworthy';
      blockers.push({
        kind: handoff === undefined ? 'handoff_not_started' : 'handoff_incomplete',
        resourceKind: resource.resourceKind,
        resourceId: resource.resourceId,
        detail:
          handoff === undefined
            ? 'No handoff exists for a cloud-authoritative resource'
            : `Handoff ${handoff.transferId} is ${handoff.phase}`
      });
    }

    if (resource.runningWork === null) {
      blockers.push({
        kind: 'running_work_unverified',
        resourceKind: resource.resourceKind,
        resourceId: resource.resourceId,
        detail: 'The execution ledger could not report running work for this resource'
      });
    } else if ((resource.runningWork ?? 0) > 0) {
      blockers.push({
        kind: 'running_work',
        resourceKind: resource.resourceKind,
        resourceId: resource.resourceId,
        detail: `${resource.runningWork} execution(s) still running`
      });
    }

    resources.push({
      resourceKind: resource.resourceKind,
      resourceId: resource.resourceId,
      disposition,
      requiresHandoff,
      reason,
      sizeBytes: resource.sizeBytes ?? null
    });

    if (disposition === 'export' && (resource.authority !== 'local' || sealed))
      deletion.push({
        resourceKind: resource.resourceKind,
        resourceId: resource.resourceId,
        action: 'delete-after-handoff'
      });
    else if (disposition !== 'export')
      deletion.push({
        resourceKind: resource.resourceKind,
        resourceId: resource.resourceId,
        action: 'retain-server-copy',
        reason
      });
  }

  const unsynced = input.pendingIntents
    .filter((intent) => intent.settled === undefined)
    .map((intent) => {
      blockers.push({
        kind: 'unsynced_writes',
        resourceKind: intent.resourceKind,
        resourceId: intent.resourceId,
        detail: `Pending ${intent.operation} ${intent.requestKey} has not settled`
      });
      return {
        requestKey: intent.requestKey,
        resourceId: intent.resourceId,
        operation: intent.operation
      };
    });

  const totals = resources.reduce(
    (acc, resource) => ({
      export: acc.export + (resource.disposition === 'export' ? 1 : 0),
      referenceOnly: acc.referenceOnly + (resource.disposition === 'reference-only' ? 1 : 0),
      notExported: acc.notExported + (resource.disposition === 'not-exported' ? 1 : 0),
      bytes: acc.bytes + (resource.disposition === 'export' ? (resource.sizeBytes ?? 0) : 0)
    }),
    { export: 0, referenceOnly: 0, notExported: 0, bytes: 0 }
  );

  const body = {
    tenantId: input.tenantId,
    generatedAt: input.generatedAt,
    resources,
    blockers,
    unsynced,
    deletion
  };
  const planId = `sha256:${createHash('sha256').update(canonicalJson(body)).digest('hex')}`;

  return {
    planId,
    tenantId: input.tenantId,
    generatedAt: input.generatedAt,
    ready: blockers.length === 0,
    resources,
    blockers,
    unsynced,
    deletion,
    totals
  };
}
