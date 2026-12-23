import type { AssetLocalization } from '@keeco/contracts';
import type {
  SkillAssetMetaRecord,
  SkillDraftRecord,
  SkillRecord,
  SkillRevisionRecord,
  SkillRevocationRecord
} from './types.js';

/**
 * Persistence port. Atomicity rules live HERE, not in the service:
 * - appendRevision serializes on the skill row (PG: SELECT ... FOR UPDATE),
 *   computes the next revision number, applies the idempotent skip when the
 *   latest ready revision already carries the same digest, and updates the
 *   skill's latest pointers — all-or-nothing.
 * - revokeRevision inserts the tombstone once (UNIQUE tenant+revision) and
 *   marks the revision revoked; a repeat returns the first tombstone.
 */
export interface SkillStore {
  /** Trusted same-store consumer: retain the original source state through its commit. */
  withReadCommitGuard?<T>(tenantId: string, task: () => Promise<T>): Promise<T>;
  /** Explicit no-write path. Missing support must not fall back to lazy-migrating reads. */
  readOnly?(): SkillStoreReader;
  createSkill(record: SkillRecord): Promise<'created' | 'conflict'>;
  updateSkillProfile(
    tenantId: string,
    id: string,
    localization: AssetLocalization,
    now: Date,
    expectedLatestRevisionId?: string | null
  ): Promise<boolean>;
  updateSkillStatus(
    tenantId: string,
    id: string,
    status: SkillRecord['status'],
    now: Date
  ): Promise<boolean>;
  getSkill(tenantId: string, key: { id?: string; key?: string }): Promise<SkillRecord | null>;
  listSkills(tenantId: string, limit: number, offset?: number): Promise<SkillRecord[]>;

  // Private drafts are keyed by all three identities. No tenant-wide or
  // administrator fallback may select or replace another author's draft.
  /** Optional CAS; null means create-only. Exact content retries are idempotent. */
  putDraft(record: SkillDraftRecord, expectedContentDigest?: string | null): Promise<void>;
  getDraft(
    tenantId: string,
    skillId: string,
    ownerUserId: string
  ): Promise<SkillDraftRecord | null>;
  deleteDraft(tenantId: string, skillId: string, ownerUserId: string): Promise<boolean>;

  appendRevision(input: {
    tenantId: string;
    skillId: string;
    now: Date;
    make: (
      revisionNumber: number,
      predecessorRevisionId: string | null
    ) => Omit<SkillRevisionRecord, 'revisionNumber' | 'tenantId' | 'skillId'>;
    /** When set and the latest ready non-revoked revision carries this digest, skip. */
    skipIfLatestDigest?: string;
    /** Compare-and-swap publication guard, checked under the skill row lock. */
    expectedLatestRevisionId?: string | null;
    /** Apply this profile patch only when a new revision commits. */
    profile?: AssetLocalization;
    /** Creator confirmation guard, checked atomically with the publication. */
    expectedDraft?: {
      ownerUserId: string;
      contentDigest: string;
      localization?: AssetLocalization;
      name: import('@keeco/contracts').AssetText;
      description: import('@keeco/contracts').AssetText;
    };
  }): Promise<{ revision: SkillRevisionRecord; action: 'created' | 'skipped' }>;
  getRevision(tenantId: string, id: string): Promise<SkillRevisionRecord | null>;
  listRevisions(tenantId: string, skillId: string): Promise<SkillRevisionRecord[]>;

  revokeRevision(input: {
    tenantId: string;
    revisionId: string;
    revocation: SkillRevocationRecord;
    now: Date;
  }): Promise<{ revocation: SkillRevocationRecord; replayed: boolean }>;
  getRevocation(tenantId: string, revisionId: string): Promise<SkillRevocationRecord | null>;

  putAssetMeta(record: SkillAssetMetaRecord): Promise<'created' | 'exists'>;
  getAssetMeta(tenantId: string, contentDigest: string): Promise<SkillAssetMetaRecord | null>;
}

export type SkillStoreReader = Pick<SkillStore, 'getSkill' | 'getRevision' | 'listRevisions'>;
