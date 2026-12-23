import type { SkillExternalSource } from './external-source.js';
import type { SkillImportedSource } from './imported-source.js';
import type { SkillCreationEvidence, SkillNativeBuild } from './native-authoring.js';
import type { AssetLocalization, AssetText } from '@keeco/contracts';
/**
 * Skills domain records: mirrors the legacy skills domain
 * essentials — skill catalog rows with latest-revision pointers, immutable
 * content-addressed revisions, revocation tombstones (rows never deleted),
 * private authoring drafts, and content-addressed asset metadata. Asset bytes
 * belong to P13 artifacts; this package persists metadata + digests only.
 */

export type SkillStatus = 'active' | 'archived';
export type RevisionStatus = 'ready' | 'needs_resolution';

export type SkillErrorCode =
  | 'skill_forbidden'
  | 'skill_unavailable'
  | 'skill_not_found'
  | 'skill_key_conflict'
  | 'skill_conflict'
  | 'invalid_skill'
  | 'invalid_manifest'
  | 'invalid_revision'
  | 'invalid_draft'
  | 'revision_not_found'
  | 'skill_archived'
  // E01 round-5 execution-binding instruction reads: the entry bytes are part
  // of the sealed closure, so revocation and missing/unverifiable bytes are
  // first-class refusals — 'ready' metadata never substitutes for bytes.
  | 'skill_revoked'
  | 'skill_bytes_missing'
  // E01 round-6: a canceled in-flight read (consumer abort) propagates as
  // itself instead of masquerading as missing bytes.
  | 'skill_read_canceled'
  // E01 round-7: the read's own deadline cut it off — the byte source stopped
  // making progress within the bound and the read refused instead of hanging.
  | 'skill_read_timeout';

export class SkillError extends Error {
  /**
   * E01 round-8 — when a read settles while its byte source is still being
   * released (a late-opening reader, or a close that could not confirm within
   * the read's bound), the thrown refusal carries the tracked takeover so the
   * ongoing cleanup responsibility stays observable. Structurally identical
   * to `SkillReadCleanupWatch` (instruction.ts) without a runtime cycle.
   */
  cleanup?: {
    readonly resource: string;
    readonly settled: Promise<{ released: boolean; failure?: string }>;
  };
  constructor(
    readonly code: SkillErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'SkillError';
  }
}

export interface SkillRecord extends Omit<AssetLocalization, 'name' | 'description'> {
  id: string;
  tenantId: string;
  key: string;
  name: AssetText;
  description: AssetText;
  status: SkillStatus;
  creation?: SkillCreationEvidence | null;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  latestRevisionDigest: string | null;
  latestRevisionStatus: RevisionStatus | null;
  latestRevisionRevoked: boolean;
  latestOperations: string[];
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface SkillRevisionRecord {
  externalSource?: SkillExternalSource | null;
  importedSource?: SkillImportedSource | null;
  nativeBuild?: SkillNativeBuild | null;
  id: string;
  tenantId: string;
  skillId: string;
  revisionNumber: number;
  status: RevisionStatus;
  /** Canonical manifest; null while the revision waits for resolution. */
  manifest: unknown | null;
  manifestDigest: string | null;
  sourceDigest: string;
  reasonCodes: string[];
  revoked: boolean;
  createdBy: string;
  createdAt: Date;
}

export interface SkillRevocationRecord {
  id: string;
  tenantId: string;
  revisionId: string;
  reasonCode: string;
  createdBy: string;
  createdAt: Date;
}

export interface SkillDraftRecord {
  tenantId: string;
  skillId: string;
  ownerUserId: string;
  sourceRef: string;
  sourceDigest: string;
  content: string;
  contentDigest: string;
  updatedAt: Date;
}

export interface SkillAssetMetaRecord {
  tenantId: string;
  contentDigest: string;
  mediaType: string;
  sizeBytes: number;
  createdBy: string;
  createdAt: Date;
}
