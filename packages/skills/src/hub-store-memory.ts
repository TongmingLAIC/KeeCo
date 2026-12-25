import type {
  HubAcquisitionRecord,
  HubAcquisitionStatus,
  HubSkillUseFacts
} from './hub-contracts.js';
import type { HubAcquisitionPatch, HubUseFactFilter, SkillHubStore } from './hub-store.js';

/** Single-node twin of {@link SqlSkillHubStore} for no-database setups. */
export class InMemorySkillHubStore implements SkillHubStore {
  private readonly acquisitions = new Map<string, HubAcquisitionRecord>();
  private readonly useFacts = new Map<string, HubSkillUseFacts>();

  private applyPatch(
    record: HubAcquisitionRecord,
    patch: HubAcquisitionPatch
  ): HubAcquisitionRecord {
    const next: HubAcquisitionRecord = { ...record };
    if ('publishSource' in patch) next.publishSource = patch.publishSource ?? undefined;
    if ('requestedVersion' in patch) next.requestedVersion = patch.requestedVersion ?? null;
    if ('actualVersion' in patch) next.actualVersion = patch.actualVersion ?? null;
    if ('archiveDigest' in patch) next.archiveDigest = patch.archiveDigest ?? null;
    if ('declaredDigest' in patch) next.declaredDigest = patch.declaredDigest ?? null;
    if ('previewManifestDigest' in patch)
      next.previewManifestDigest = patch.previewManifestDigest ?? null;
    if ('manifestDigest' in patch) next.manifestDigest = patch.manifestDigest ?? null;
    if ('entryContentDigest' in patch) next.entryContentDigest = patch.entryContentDigest ?? null;
    if ('sourceKind' in patch) next.sourceKind = patch.sourceKind ?? null;
    if ('sourceUrl' in patch) next.sourceUrl = patch.sourceUrl ?? null;
    if ('finalUrl' in patch) next.finalUrl = patch.finalUrl ?? null;
    if ('fetchedAt' in patch) next.fetchedAt = patch.fetchedAt ?? null;
    if ('inspectionVersion' in patch) next.inspectionVersion = patch.inspectionVersion ?? 1;
    if ('findings' in patch) next.findings = patch.findings ?? [];
    if ('status' in patch && patch.status) next.status = patch.status;
    if ('failure' in patch) next.failure = patch.failure ?? null;
    if ('installable' in patch) next.installable = patch.installable ?? false;
    if ('localSkillId' in patch) next.localSkillId = patch.localSkillId ?? null;
    if ('localRevisionId' in patch) next.localRevisionId = patch.localRevisionId ?? null;
    if ('publicationDigest' in patch) next.publicationDigest = patch.publicationDigest ?? null;
    next.updatedAt = new Date().toISOString();
    return next;
  }

  private scoped(tenantId: string): HubAcquisitionRecord[] {
    return [...this.acquisitions.values()].filter((row) => row.tenantId === tenantId);
  }

  async insertAcquisition(record: HubAcquisitionRecord): Promise<'created' | 'conflict'> {
    for (const row of this.acquisitions.values()) {
      if (row.tenantId === record.tenantId && row.token === record.token) return 'conflict';
    }
    this.acquisitions.set(record.id, record);
    return 'created';
  }

  async getAcquisition(tenantId: string, id: string): Promise<HubAcquisitionRecord | null> {
    const row = this.acquisitions.get(id);
    return row && row.tenantId === tenantId ? row : null;
  }

  async getAcquisitionByToken(
    tenantId: string,
    token: string
  ): Promise<HubAcquisitionRecord | null> {
    return this.scoped(tenantId).find((row) => row.token === token) ?? null;
  }

  async findInstalledAcquisition(
    tenantId: string,
    sourceKey: string,
    remoteAssetId: string,
    actualVersion: string,
    archiveDigest: string,
    manifestDigest: string
  ): Promise<HubAcquisitionRecord | null> {
    return (
      this.scoped(tenantId).find(
        (row) =>
          row.sourceKey === sourceKey &&
          row.remoteAssetId === remoteAssetId &&
          row.actualVersion === actualVersion &&
          row.archiveDigest === archiveDigest &&
          row.manifestDigest === manifestDigest &&
          row.status === 'installed'
      ) ?? null
    );
  }

  async transitionAcquisition(
    tenantId: string,
    id: string,
    expected: readonly HubAcquisitionStatus[],
    patch: HubAcquisitionPatch
  ): Promise<HubAcquisitionRecord | null> {
    const row = await this.getAcquisition(tenantId, id);
    if (!row || !expected.includes(row.status)) return null;
    const next = this.applyPatch(row, patch);
    this.acquisitions.set(id, next);
    return next;
  }

  async updateAcquisition(
    tenantId: string,
    id: string,
    patch: HubAcquisitionPatch
  ): Promise<HubAcquisitionRecord | null> {
    const row = await this.getAcquisition(tenantId, id);
    if (!row) return null;
    const next = this.applyPatch(row, patch);
    this.acquisitions.set(id, next);
    return next;
  }

  async listAcquisitions(
    tenantId: string,
    filter: {
      status?: HubAcquisitionStatus;
      remoteAssetId?: string;
      limit?: number;
      before?: { createdAt: string; id: string };
    }
  ): Promise<HubAcquisitionRecord[]> {
    const rows = this.scoped(tenantId)
      .filter((row) => !filter.status || row.status === filter.status)
      .filter((row) => !filter.remoteAssetId || row.remoteAssetId === filter.remoteAssetId)
      .filter(
        (row) =>
          !filter.before ||
          row.createdAt < filter.before.createdAt ||
          (row.createdAt === filter.before.createdAt && row.id < filter.before.id)
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return rows.slice(0, Math.min(filter.limit ?? 100, 500));
  }

  async findInstalledByLocalSkill(
    tenantId: string,
    localSkillId: string
  ): Promise<HubAcquisitionRecord | null> {
    const rows = this.scoped(tenantId)
      .filter((row) => row.localSkillId === localSkillId && row.status === 'installed')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return rows[0] ?? null;
  }

  async insertUseFact(fact: HubSkillUseFacts): Promise<'created' | 'replayed'> {
    for (const row of this.useFacts.values()) {
      if (row.tenantId === fact.tenantId && row.dedupeKey === fact.dedupeKey) return 'replayed';
    }
    this.useFacts.set(fact.id, fact);
    return 'created';
  }

  async listUseFacts(tenantId: string, filter: HubUseFactFilter): Promise<HubSkillUseFacts[]> {
    const rows = [...this.useFacts.values()]
      .filter((row) => row.tenantId === tenantId)
      .filter((row) => !filter.principalUserId || row.principalUserId === filter.principalUserId)
      .filter((row) => !filter.sessionId || row.sessionId === filter.sessionId)
      .filter((row) => !filter.runId || row.runId === filter.runId)
      .filter((row) => !filter.skillId || row.skillId === filter.skillId)
      .filter((row) => !filter.useKind || row.useKind === filter.useKind)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return rows.slice(0, Math.min(filter.limit ?? 200, 1000));
  }
}
