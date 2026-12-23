import type { DeliveryRecoveryCursor } from './delivery-recovery.js';
import { canonicalJson } from './canonical-json.js';
import type {
  DeliveryManifest,
  SessionResourceLink,
  SessionResourceRelation
} from '@keeco/contracts';
import type { SessionTenantScope } from './ports.js';
import type {
  ResourceLinkInput,
  SessionResourceStore,
  ValidationSnapshotEntry
} from './resources.js';
import type { SessionDeliveryStore } from './delivery.js';

/** US09 single-node twin of the resource/surface/delivery stores. */
export class InMemorySessionResourceStore implements SessionResourceStore, SessionDeliveryStore {
  private readonly links = new Map<string, SessionResourceLink & { tenantId: string }>();
  private readonly validations = new Map<
    string,
    {
      tenantId: string;
      state: 'unverified' | 'verified' | 'stale' | 'failed';
      validatedAgainst: ValidationSnapshotEntry[];
      validatedBy: string;
      at: string;
    }
  >();
  private readonly manifests = new Map<
    string,
    DeliveryManifest & { tenantId: string; executing: string[] }
  >();

  async insertLink(
    scope: SessionTenantScope,
    input: ResourceLinkInput & { sessionId: string; linkId: string; now: Date }
  ): Promise<{ outcome: 'linked' | 'duplicate'; link: SessionResourceLink }> {
    const existing = [...this.links.values()].find(
      (l) =>
        l.tenantId === scope.tenantId &&
        l.sessionId === input.sessionId &&
        l.relation === input.relation &&
        l.resourceId === input.resourceId &&
        l.versionRef === input.versionRef &&
        l.sourceRef === input.sourceRef
    );
    if (existing) return { outcome: 'duplicate', link: this.projectLink(existing) };
    const link: SessionResourceLink = {
      linkId: input.linkId,
      sessionId: input.sessionId,
      relation: input.relation,
      resourceId: input.resourceId,
      versionRef: input.versionRef,
      sourceRef: input.sourceRef,
      audience: input.audience,
      ...(input.sourceInputSeq !== undefined ? { sourceInputSeq: input.sourceInputSeq } : {}),
      ...(input.answeringInputSeq !== undefined
        ? { answeringInputSeq: input.answeringInputSeq }
        : {}),
      linkedAt: input.now.toISOString(),
      unlinkedAt: null
    };
    this.links.set(link.linkId, { ...link, tenantId: scope.tenantId });
    return { outcome: 'linked', link: { ...link } };
  }

  async unlinkLink(
    scope: SessionTenantScope,
    sessionId: string,
    linkId: string,
    now: Date
  ): Promise<SessionResourceLink | null> {
    const link = this.links.get(linkId);
    if (
      !link ||
      link.tenantId !== scope.tenantId ||
      link.sessionId !== sessionId ||
      link.unlinkedAt !== null
    )
      return null;
    link.unlinkedAt = now.toISOString();
    return this.projectLink(link);
  }

  async listLinks(
    scope: SessionTenantScope,
    sessionId: string,
    filter?: { relation?: SessionResourceRelation; activeOnly?: boolean }
  ): Promise<SessionResourceLink[]> {
    return [...this.links.values()]
      .filter(
        (l) =>
          l.tenantId === scope.tenantId &&
          l.sessionId === sessionId &&
          (filter?.relation === undefined || l.relation === filter.relation) &&
          (!filter?.activeOnly || l.unlinkedAt === null)
      )
      .map((l) => this.projectLink(l));
  }

  async isResourceLinked(tenantId: string, resourceIds: readonly string[]): Promise<boolean> {
    const wanted = new Set(resourceIds);
    return [...this.links.values()].some(
      (link) =>
        link.tenantId === tenantId && link.unlinkedAt === null && wanted.has(link.resourceId)
    );
  }

  private projectLink(row: SessionResourceLink & { tenantId: string }): SessionResourceLink {
    const { tenantId: _tenantId, ...link } = row;
    return structuredClone(link);
  }

  private validationKey(sessionId: string, resourceId: string, versionRef: string): string {
    return `${sessionId}:${resourceId}:${versionRef}`;
  }

  async upsertValidation(input: {
    tenantId: string;
    sessionId: string;
    resourceId: string;
    versionRef: string;
    state: 'unverified' | 'verified' | 'stale' | 'failed';
    validatedAgainst: readonly ValidationSnapshotEntry[];
    failure?: string;
    validatedBy: string;
    now: Date;
  }): Promise<void> {
    this.validations.set(this.validationKey(input.sessionId, input.resourceId, input.versionRef), {
      tenantId: input.tenantId,
      state: input.state,
      validatedAgainst: [...input.validatedAgainst],
      validatedBy: input.validatedBy,
      at: input.now.toISOString()
    });
  }

  async getValidation(
    scope: SessionTenantScope,
    sessionId: string,
    resourceId: string,
    versionRef: string
  ): Promise<{
    state: 'unverified' | 'verified' | 'stale' | 'failed';
    validatedAgainst: readonly ValidationSnapshotEntry[];
  } | null> {
    const row = this.validations.get(this.validationKey(sessionId, resourceId, versionRef));
    return row?.tenantId === scope.tenantId
      ? { state: row.state, validatedAgainst: structuredClone(row.validatedAgainst) }
      : null;
  }

  async staleDependents(
    scope: SessionTenantScope,
    sessionId: string,
    toContentRef: string,
    now: Date
  ): Promise<number> {
    let count = 0;
    for (const [key, row] of this.validations) {
      if (!key.startsWith(`${sessionId}:`)) continue;
      if (row.tenantId !== scope.tenantId || row.state !== 'verified') continue;
      if (row.validatedAgainst.some((entry) => entry.toContentRef === toContentRef)) {
        row.state = 'stale';
        row.at = now.toISOString();
        count++;
      }
    }
    return count;
  }

  async insertManifest(row: {
    manifestId: string;
    tenantId: string;
    sessionId: string;
    items: DeliveryManifest['items'];
    targets: DeliveryManifest['targets'];
    sourceInputSeq?: number | null;
    answeringInputSeq?: number | null;
    now: Date;
  }): Promise<DeliveryManifest> {
    const existing = this.manifests.get(row.manifestId);
    if (existing) {
      if (
        existing.tenantId !== row.tenantId ||
        existing.sessionId !== row.sessionId ||
        canonicalJson(existing.items) !== canonicalJson(row.items) ||
        canonicalJson(existing.targets) !== canonicalJson(row.targets)
      )
        throw new Error('manifest_identity_conflict');
      return this.projectManifest(existing);
    }
    const manifest = {
      manifestId: row.manifestId,
      tenantId: row.tenantId,
      sessionId: row.sessionId,
      sourceInputSeq: row.sourceInputSeq ?? null,
      answeringInputSeq: row.answeringInputSeq ?? null,
      items: row.items,
      targets: row.targets,
      status: 'draft' as const,
      receipts: [],
      executing: []
    };
    this.manifests.set(row.manifestId, manifest);
    return this.projectManifest(manifest);
  }

  private projectManifest(
    row: DeliveryManifest & { tenantId: string; executing: string[] }
  ): DeliveryManifest {
    const { tenantId: _t, executing: _e, ...manifest } = row;
    return structuredClone(manifest);
  }

  async pendingTargets(
    limit: number,
    after?: DeliveryRecoveryCursor
  ): Promise<Array<{ tenantId: string; manifestId: string; targetId: string }>> {
    const rows = [...this.manifests.values()].flatMap((manifest) =>
      manifest.executing.map((targetId) => ({
        tenantId: manifest.tenantId,
        manifestId: manifest.manifestId,
        targetId
      }))
    );
    rows.sort(
      (a, b) => a.manifestId.localeCompare(b.manifestId) || a.targetId.localeCompare(b.targetId)
    );
    const next = after
      ? rows.findIndex(
          (row) =>
            row.manifestId.localeCompare(after.manifestId) > 0 ||
            (row.manifestId === after.manifestId && row.targetId.localeCompare(after.targetId) > 0)
        )
      : 0;
    const start = Math.max(0, next);
    return [...rows.slice(start), ...rows.slice(0, start)].slice(
      0,
      Math.max(1, Math.min(100, limit))
    );
  }

  async getManifest(
    scope: SessionTenantScope,
    manifestId: string
  ): Promise<DeliveryManifest | null> {
    const row = this.manifests.get(manifestId);
    return row && row.tenantId === scope.tenantId ? this.projectManifest(row) : null;
  }

  async setApproval(input: {
    scope: SessionTenantScope;
    manifestId: string;
    approvedBy: string;
    now: Date;
  }): Promise<DeliveryManifest | null> {
    const row = this.manifests.get(input.manifestId);
    if (!row || row.tenantId !== input.scope.tenantId) return null;
    if (row.status !== 'draft' && row.status !== 'pending_approval') return null;
    row.status = 'approved';
    row.approvedBy = input.approvedBy;
    return this.projectManifest(row);
  }

  async claimTarget(input: {
    scope: SessionTenantScope;
    manifestId: string;
    targetId: string;
  }): Promise<boolean> {
    const row = this.manifests.get(input.manifestId);
    if (!row || row.tenantId !== input.scope.tenantId) return false;
    if (row.executing.includes(input.targetId)) return false;
    row.executing.push(input.targetId);
    row.status = 'executing';
    return true;
  }

  async appendReceipt(input: {
    scope: SessionTenantScope;
    manifestId: string;
    receipt: DeliveryManifest['receipts'][number];
    now: Date;
  }): Promise<DeliveryManifest> {
    const row = this.manifests.get(input.manifestId)!;
    if (!row || row.tenantId !== input.scope.tenantId) throw new Error('manifest_not_found');
    const prior = row.receipts.find((receipt) => receipt.targetId === input.receipt.targetId);
    if (prior && (prior.outcome !== 'unknown' || input.receipt.outcome === 'unknown'))
      return this.projectManifest(row);
    row.receipts = [
      ...row.receipts.filter((r) => r.targetId !== input.receipt.targetId),
      input.receipt
    ];
    const terminal = row.receipts.length >= row.targets.length;
    const anyFailed = row.receipts.some((r) => r.outcome === 'failed');
    const anyUnknown = row.receipts.some((r) => r.outcome === 'unknown');
    row.status = !terminal
      ? 'executing'
      : anyFailed
        ? 'failed'
        : anyUnknown
          ? 'partial'
          : 'completed';
    return this.projectManifest(row);
  }
}
