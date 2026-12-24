import type {
  HubAcquisitionRecord,
  HubAcquisitionStatus,
  HubInspectionFinding,
  HubPublishSource,
  HubSkillUseFacts,
  HubSkillUseKind
} from './hub-contracts.js';

/**
 * Persistence port for hub acquisitions and skill use facts. Acquisition rows
 * are the durable receipt of a preview/confirm exchange: crash recovery,
 * idempotent re-confirmation and "same tenant/source/version/digest reuses
 * the local revision" all read from here, never from process memory.
 */

export interface HubAcquisitionPatch {
  /** Already-normalized upstream value; null clears it back to unknown. */
  publishSource?: HubPublishSource | null;
  requestedVersion?: string | null;
  actualVersion?: string | null;
  archiveDigest?: string | null;
  declaredDigest?: string | null;
  previewManifestDigest?: string | null;
  manifestDigest?: string | null;
  entryContentDigest?: string | null;
  sourceKind?: 'archive' | 'url' | null;
  sourceUrl?: string | null;
  finalUrl?: string | null;
  fetchedAt?: string | null;
  inspectionVersion?: number;
  findings?: HubInspectionFinding[];
  status?: HubAcquisitionStatus;
  failure?: { code: string; message: string } | null;
  installable?: boolean;
  localSkillId?: string | null;
  localRevisionId?: string | null;
  publicationDigest?: string | null;
}

export interface HubUseFactFilter {
  principalUserId?: string;
  sessionId?: string;
  runId?: string;
  skillId?: string;
  useKind?: HubSkillUseKind;
  limit?: number;
}

export interface SkillHubStore {
  insertAcquisition(record: HubAcquisitionRecord): Promise<'created' | 'conflict'>;
  getAcquisition(tenantId: string, id: string): Promise<HubAcquisitionRecord | null>;
  getAcquisitionByToken(tenantId: string, token: string): Promise<HubAcquisitionRecord | null>;
  /** Same tenant/source/version/digest fingerprint reuse. */
  findInstalledAcquisition(
    tenantId: string,
    sourceKey: string,
    remoteAssetId: string,
    actualVersion: string,
    archiveDigest: string,
    manifestDigest: string
  ): Promise<HubAcquisitionRecord | null>;
  /** CAS-flavored status transition; null when the row is in another state. */
  transitionAcquisition(
    tenantId: string,
    id: string,
    expected: readonly HubAcquisitionStatus[],
    patch: HubAcquisitionPatch
  ): Promise<HubAcquisitionRecord | null>;
  /** Unconditional facts update (preview refresh on the same row). */
  updateAcquisition(
    tenantId: string,
    id: string,
    patch: HubAcquisitionPatch
  ): Promise<HubAcquisitionRecord | null>;
  listAcquisitions(
    tenantId: string,
    filter: {
      status?: HubAcquisitionStatus;
      remoteAssetId?: string;
      limit?: number;
      before?: { createdAt: string; id: string };
    }
  ): Promise<HubAcquisitionRecord[]>;
  /** Latest installed acquisition whose local skill is exactly this id — the
   *  hub-ownership test use-fact recording asks about. null = not hub-sourced. */
  findInstalledByLocalSkill(
    tenantId: string,
    localSkillId: string
  ): Promise<HubAcquisitionRecord | null>;
  /** Dedupe on (tenant, dedupeKey): replays return 'replayed'. */
  insertUseFact(fact: HubSkillUseFacts): Promise<'created' | 'replayed'>;
  listUseFacts(tenantId: string, filter: HubUseFactFilter): Promise<HubSkillUseFacts[]>;
}
