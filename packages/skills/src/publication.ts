import { defineTable, type StorageEngine } from '@keeco/storage/driver';
import { digestPattern, sha256Digest } from './manifest.js';
import type { SkillService } from './service.js';
import { SkillError } from './types.js';

export interface SkillPublicationPin {
  readonly tenantId: string;
  readonly skillId: string;
  readonly revisionId: string;
  readonly sourceDigest: string;
  readonly manifestDigest: string;
  readonly entryContentDigest: string;
}

export type SkillPublicationRevision = SkillPublicationPin & { readonly revisionDigest: string };

/** Domain-separated digest includes identity, never just interchangeable bytes. */
export function skillPublicationDigest(pin: SkillPublicationPin): string {
  if (
    ![pin.tenantId, pin.skillId, pin.revisionId].every(
      (value) => typeof value === 'string' && value.length > 0
    ) ||
    ![pin.sourceDigest, pin.manifestDigest, pin.entryContentDigest].every(
      (value) => typeof value === 'string' && digestPattern.test(value)
    )
  ) {
    throw new SkillError('invalid_revision', 'Skill publication identity is invalid');
  }
  return sha256Digest(
    JSON.stringify([
      'keeco.skill-publication/v1',
      pin.tenantId,
      pin.skillId,
      pin.revisionId,
      pin.sourceDigest,
      pin.manifestDigest,
      pin.entryContentDigest
    ])
  );
}

export interface SkillPublicationStore {
  save(revision: SkillPublicationRevision): Promise<void>;
  read(tenantId: string, digest: string): Promise<SkillPublicationRevision | null>;
}

export const skillPublicationRevisionsTable = defineTable({
  name: 'skill_publication_revisions',
  columns: {
    tenant_id: { type: 'text' },
    revision_digest: { type: 'text' },
    skill_id: { type: 'text' },
    skill_revision_id: { type: 'text' },
    source_digest: { type: 'text' },
    manifest_digest: { type: 'text' },
    entry_content_digest: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'revision_digest']]
});

const COLUMNS =
  'tenant_id, revision_digest, skill_id, skill_revision_id, source_digest, manifest_digest, entry_content_digest';

/** Immutable publication facts of every host; SkillPublicationService still verifies live revision bytes. */
export class SqlSkillPublicationStore implements SkillPublicationStore {
  constructor(private readonly engine: StorageEngine) {}

  async save(revision: SkillPublicationRevision): Promise<void> {
    if (skillPublicationDigest(revision) !== revision.revisionDigest)
      throw new SkillError('invalid_revision', 'Skill publication integrity failure');
    await this.engine.query(
      `INSERT INTO skill_publication_revisions (${COLUMNS})
       VALUES (?,?,?,?,?,?,?) ON CONFLICT (tenant_id,revision_digest) DO NOTHING`,
      [
        revision.tenantId,
        revision.revisionDigest,
        revision.skillId,
        revision.revisionId,
        revision.sourceDigest,
        revision.manifestDigest,
        revision.entryContentDigest
      ]
    );
  }

  async read(tenantId: string, digest: string): Promise<SkillPublicationRevision | null> {
    const row = (
      await this.engine.query(
        `SELECT ${COLUMNS} FROM skill_publication_revisions WHERE tenant_id=? AND revision_digest=?`,
        [tenantId, digest]
      )
    ).rows[0];
    if (!row) return null;
    const revision = {
      tenantId: String(row['tenant_id']),
      revisionDigest: String(row['revision_digest']),
      skillId: String(row['skill_id']),
      revisionId: String(row['skill_revision_id']),
      sourceDigest: String(row['source_digest']),
      manifestDigest: String(row['manifest_digest']),
      entryContentDigest: String(row['entry_content_digest'])
    };
    if (skillPublicationDigest(revision) !== digest)
      throw new SkillError('invalid_revision', 'Skill publication integrity failure');
    return revision;
  }
}

/** Caller proves current workspace access. Reads remain tenant-scoped and every
 * resolution verifies the owning revision and actual entry bytes again. */
export class SkillPublicationService {
  constructor(
    private readonly skills: SkillService,
    private readonly store: SkillPublicationStore
  ) {}

  async capture(tenantId: string, revisionId: string): Promise<SkillPublicationRevision> {
    const current = await this.current(tenantId, revisionId);
    await this.store.save(current);
    const stored = await this.store.read(tenantId, current.revisionDigest);
    if (!stored) throw new SkillError('invalid_revision', 'Skill publication was not persisted');
    return stored;
  }

  async resolve(tenantId: string, digest: string): Promise<SkillPublicationRevision> {
    return this.resolveWithReader(tenantId, digest, this.skills);
  }

  async resolveReadOnly(tenantId: string, digest: string): Promise<SkillPublicationRevision> {
    return this.resolveWithReader(tenantId, digest, this.skills.readOnly());
  }

  private async resolveWithReader(
    tenantId: string,
    digest: string,
    reader: Pick<SkillService, 'getRevision' | 'readInstruction'>
  ): Promise<SkillPublicationRevision> {
    const stored = await this.store.read(tenantId, digest);
    if (!stored) throw new SkillError('revision_not_found', 'Skill publication not found');
    const current = await this.current(tenantId, stored.revisionId, reader);
    if (current.revisionDigest !== digest)
      throw new SkillError('invalid_revision', 'Skill revision no longer matches the publication');
    // Keep the persisted pin representation used by capture/source artifacts.
    // The fresh digest above proves every identity/content field without changing wire order.
    return stored;
  }

  private async current(
    tenantId: string,
    revisionId: string,
    reader: Pick<SkillService, 'getRevision' | 'readInstruction'> = this.skills
  ): Promise<SkillPublicationRevision> {
    const revision = await reader.getRevision(tenantId, revisionId);
    const document = await reader.readInstruction(tenantId, revisionId);
    if (revision.revoked) throw new SkillError('skill_revoked', 'Skill revision was revoked');
    if (revision.manifestDigest !== document.manifestDigest)
      throw new SkillError('invalid_revision', 'Skill changed during publication resolution');
    const pin: SkillPublicationPin = {
      tenantId,
      skillId: revision.skillId,
      revisionId: revision.id,
      sourceDigest: revision.sourceDigest,
      manifestDigest: document.manifestDigest,
      entryContentDigest: document.entry.contentDigest
    };
    return { ...pin, revisionDigest: skillPublicationDigest(pin) };
  }
}
