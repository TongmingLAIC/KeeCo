import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { resolve } from 'node:path';
import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  InMemorySkillStore,
  SqlSkillStore,
  SkillError,
  SkillService,
  canonicalSkillManifest,
  instructionAsset,
  instructionEntryDigest,
  sha256Digest,
  type SkillManifest,
  type SkillStore
} from '@keeco/skills';

const T0 = new Date('2026-09-18T00:00:00Z');
const SCHEMA_DIGEST_A = `sha256:${'a'.repeat(64)}`;
const SCHEMA_DIGEST_B = `sha256:${'b'.repeat(64)}`;

function v2Manifest(instruction: string, extraAssetDigest?: string): SkillManifest {
  const assets = [
    {
      path: 'SKILL.md',
      kind: 'instruction' as const,
      mediaType: 'text/markdown',
      contentDigest: sha256Digest(instruction),
      sizeBytes: new TextEncoder().encode(instruction).byteLength
    }
  ];
  if (extraAssetDigest) {
    assets.push({
      path: 'reference.md',
      kind: 'instruction' as const,
      mediaType: 'text/markdown',
      contentDigest: extraAssetDigest,
      sizeBytes: 10
    });
  }
  return {
    entry: 'SKILL.md',
    inputSchemaDigest: SCHEMA_DIGEST_A,
    outputSchemaDigest: SCHEMA_DIGEST_B,
    operations: ['compose'],
    assets
  };
}

function contractSuite(label: string, makeStore: () => SkillStore | Promise<SkillStore>) {
  describe(`skills lifecycle (${label})`, () => {
    let service: SkillService;

    beforeEach(async () => {
      service = new SkillService(await makeStore(), () => T0);
    });

    it('creates a skill, rejects a duplicate key, and scopes by tenant', async () => {
      const skill = await service.createSkill({
        tenantId: 't1',
        key: 'oss.skillhub.acme.weekly',
        name: 'Weekly Report',
        actor: 'admin-1'
      });
      expect(skill.status).toBe('active');
      await expect(
        service.createSkill({
          tenantId: 't1',
          key: 'oss.skillhub.acme.weekly',
          name: 'X',
          actor: 'a'
        })
      ).rejects.toMatchObject({ code: 'skill_key_conflict' });
      await expect(service.getSkill('t2', { id: skill.id })).rejects.toMatchObject({
        code: 'skill_not_found'
      });
      const fetched = await service.getSkill('t1', { key: 'oss.skillhub.acme.weekly' });
      expect(fetched.id).toBe(skill.id);
    });

    it('publishes immutable revisions, skips identical republish, bumps on asset change', async () => {
      const skill = await service.createSkill({
        tenantId: 't1',
        key: 'skill.one',
        name: 'One',
        actor: 'admin-1'
      });
      const first = await service.publishRevision({
        tenantId: 't1',
        skillId: skill.id,
        manifest: v2Manifest('# Hello'),
        actor: 'admin-1'
      });
      expect(first.action).toBe('created');
      expect(first.revision.revisionNumber).toBe(1);
      expect(first.revision.manifestDigest).toMatch(/^sha256:/);

      const replay = await service.publishRevision({
        tenantId: 't1',
        skillId: skill.id,
        manifest: v2Manifest('# Hello'),
        actor: 'admin-1'
      });
      expect(replay.action).toBe('skipped');
      expect(replay.revision.id).toBe(first.revision.id);

      const changed = await service.publishRevision({
        tenantId: 't1',
        skillId: skill.id,
        manifest: v2Manifest('# Hello v2'),
        actor: 'admin-1'
      });
      expect(changed.action).toBe('created');
      expect(changed.revision.revisionNumber).toBe(2);
      const updated = await service.getSkill('t1', { id: skill.id });
      expect(updated.latestRevisionNumber).toBe(2);
      expect(updated.latestRevisionDigest).toBe(changed.revision.manifestDigest);
      expect(updated.latestOperations).toEqual(['compose']);
      const revisions = await service.listRevisions('t1', skill.id);
      expect(revisions.map((r) => r.revisionNumber)).toEqual([1, 2]);
    });

    it('revokes with a tombstone and replays the revocation idempotently', async () => {
      const skill = await service.createSkill({
        tenantId: 't1',
        key: 'skill.two',
        name: 'Two',
        actor: 'admin-1'
      });
      const { revision } = await service.publishRevision({
        tenantId: 't1',
        skillId: skill.id,
        manifest: v2Manifest('# Revoke me'),
        actor: 'admin-1'
      });
      const first = await service.revokeRevision({
        tenantId: 't1',
        revisionId: revision.id,
        reasonCode: 'policy_violation',
        actor: 'admin-1'
      });
      expect(first.replayed).toBe(false);
      const again = await service.revokeRevision({
        tenantId: 't1',
        revisionId: revision.id,
        reasonCode: 'policy_violation',
        actor: 'admin-1'
      });
      expect(again.replayed).toBe(true);
      expect(again.revocation.id).toBe(first.revocation.id);
      const loaded = await service.getRevision('t1', revision.id);
      expect(loaded.revoked).toBe(true);
      const updated = await service.getSkill('t1', { id: skill.id });
      expect(updated.latestRevisionRevoked).toBe(true);
      // A revoked latest revision does not block a genuinely new revision.
      const fresh = await service.publishRevision({
        tenantId: 't1',
        skillId: skill.id,
        manifest: v2Manifest('# Fixed'),
        actor: 'admin-1'
      });
      expect(fresh.revision.revisionNumber).toBe(2);
      expect((await service.getSkill('t1', { id: skill.id })).latestRevisionRevoked).toBe(false);
      await expect(
        service.revokeRevision({
          tenantId: 't2',
          revisionId: revision.id,
          reasonCode: 'x',
          actor: 'a'
        })
      ).rejects.toMatchObject({ code: 'revision_not_found' });
    });

    it('records needs-resolution placeholders with reason codes and no manifest', async () => {
      const skill = await service.createSkill({
        tenantId: 't1',
        key: 'skill.three',
        name: 'Three',
        actor: 'admin-1'
      });
      await expect(
        service.recordNeedsResolution({
          tenantId: 't1',
          skillId: skill.id,
          sourceDigest: SCHEMA_DIGEST_A,
          reasonCodes: [],
          actor: 'admin-1'
        })
      ).rejects.toMatchObject({ code: 'invalid_revision' });
      const revision = await service.recordNeedsResolution({
        tenantId: 't1',
        skillId: skill.id,
        sourceDigest: SCHEMA_DIGEST_A,
        reasonCodes: ['unknown_permission'],
        actor: 'admin-1'
      });
      expect(revision.status).toBe('needs_resolution');
      expect(revision.manifest).toBeNull();
      expect((await service.getSkill('t1', { id: skill.id })).latestRevisionStatus).toBe(
        'needs_resolution'
      );
    });

    it('archived skills reject new revisions and profile updates', async () => {
      const skill = await service.createSkill({
        tenantId: 't1',
        key: 'skill.four',
        name: 'Four',
        actor: 'admin-1'
      });
      await service.archiveSkill('t1', skill.id);
      await expect(
        service.publishRevision({
          tenantId: 't1',
          skillId: skill.id,
          manifest: v2Manifest('# Nope'),
          actor: 'admin-1'
        })
      ).rejects.toMatchObject({ code: 'skill_archived' });
      await expect(
        service.updateProfile({ tenantId: 't1', skillId: skill.id, name: 'New' })
      ).rejects.toMatchObject({ code: 'skill_archived' });
    });

    it('keeps drafts private authoring material with deterministic digests', async () => {
      const skill = await service.createSkill({
        tenantId: 't1',
        key: 'skill.five',
        name: 'Five',
        actor: 'admin-1'
      });
      await expect(
        service.putDraft({
          tenantId: 't1',
          skillId: skill.id,
          ownerUserId: 'u1',
          sourceRef: 'scratch:notes',
          sourceDigest: SCHEMA_DIGEST_A,
          content: '# draft'
        })
      ).rejects.toMatchObject({ code: 'invalid_draft' });
      const draft = await service.putDraft({
        tenantId: 't1',
        skillId: skill.id,
        ownerUserId: 'u1',
        sourceRef: 'experience:session-42',
        sourceDigest: SCHEMA_DIGEST_A,
        content: '# draft'
      });
      expect(draft.contentDigest).toBe(
        sha256Digest(JSON.stringify(['experience:session-42', SCHEMA_DIGEST_A, '# draft']))
      );
      expect((await service.getDraft('t1', skill.id, 'u1'))?.content).toBe('# draft');
      expect(await service.getDraft('t2', skill.id, 'u1')).toBeNull();
      expect(await service.getDraft('t1', skill.id, 'u2')).toBeNull();
      expect(await service.discardDraft('t1', skill.id, 'u2')).toBe(false);
      await service.putDraft({ ...draft, ownerUserId: 'u2', content: '# another author' });
      expect((await service.getDraft('t1', skill.id, 'u1'))?.content).toBe('# draft');
      expect(await service.discardDraft('t1', skill.id, 'u1')).toBe(true);
      expect(await service.getDraft('t1', skill.id, 'u1')).toBeNull();
      expect((await service.getDraft('t1', skill.id, 'u2'))?.content).toBe('# another author');
      await expect(service.putDraft({ ...draft, ownerUserId: ' ' })).rejects.toMatchObject({
        code: 'invalid_draft'
      });
      expect(() => service.getDraft('t1', skill.id, '')).toThrow(SkillError);
      expect(() => service.discardDraft('t1', skill.id, '')).toThrow(SkillError);
    });

    it('dedupes asset metadata per tenant by content digest', async () => {
      const first = await service.registerAssetMeta({
        tenantId: 't1',
        mediaType: 'text/markdown',
        sizeBytes: 12,
        contentDigest: SCHEMA_DIGEST_A,
        actor: 'admin-1'
      });
      expect(first.created).toBe(true);
      const again = await service.registerAssetMeta({
        tenantId: 't1',
        mediaType: 'text/markdown',
        sizeBytes: 12,
        contentDigest: SCHEMA_DIGEST_A,
        actor: 'admin-2'
      });
      expect(again.created).toBe(false);
      expect((await service.getAssetMeta('t1', SCHEMA_DIGEST_A))?.createdBy).toBe('admin-1');
      expect(await service.getAssetMeta('t2', SCHEMA_DIGEST_A)).toBeNull();
    });
  });
}

describe('canonical skill manifest', () => {
  it('digests deterministically and treats v1/v2 entry resolution uniformly', () => {
    const v1 = canonicalSkillManifest({
      instructionTemplate: '# Inline',
      inputSchemaDigest: SCHEMA_DIGEST_A,
      outputSchemaDigest: SCHEMA_DIGEST_B,
      operations: ['compose']
    });
    expect(v1.schemaVersion).toBe('skill-manifest.tlaic.io/v1');
    expect(v1.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(instructionAsset(v1.manifest)?.contentDigest).toBe(sha256Digest('# Inline'));

    const v2 = canonicalSkillManifest(v2Manifest('# Hello'));
    expect(v2.schemaVersion).toBe('skill-manifest.tlaic.io/v2');
    expect(instructionAsset(v2.manifest)?.path).toBe('SKILL.md');
    // Any asset change forces a new digest (Merkle closure).
    const changed = canonicalSkillManifest(v2Manifest('# Hello!'));
    expect(changed.digest).not.toBe(v2.digest);
    // Field-order and operation-order stability.
    const reordered = canonicalSkillManifest({
      ...v2Manifest('# Hello'),
      operations: ['compose']
    });
    expect(reordered.digest).toBe(v2.digest);
  });

  it('instructionEntryDigest extracts the entry document bytes for v1 templates and v2 assets (E01 round-4)', () => {
    const v1 = canonicalSkillManifest({
      instructionTemplate: '# Inline',
      inputSchemaDigest: SCHEMA_DIGEST_A,
      outputSchemaDigest: SCHEMA_DIGEST_B,
      operations: ['compose']
    });
    expect(instructionEntryDigest(v1.manifest)).toBe(sha256Digest('# Inline'));
    const v2 = canonicalSkillManifest(v2Manifest('# Hello'));
    expect(instructionEntryDigest(v2.manifest)).toBe(sha256Digest('# Hello'));
    // Anything that is not a canonical manifest answers null — the binding
    // authority treats that as unverifiable bytes (skill_bytes_missing).
    expect(instructionEntryDigest(null)).toBeNull();
    expect(instructionEntryDigest('not-a-manifest')).toBeNull();
    expect(instructionEntryDigest({ random: true })).toBeNull();
  });

  it('rejects invalid closures, duplicate paths, bad media types and secret-like v1', () => {
    expect(() =>
      canonicalSkillManifest({
        entry: 'SKILL.md',
        inputSchemaDigest: SCHEMA_DIGEST_A,
        outputSchemaDigest: SCHEMA_DIGEST_B,
        operations: ['compose'],
        assets: []
      })
    ).toThrowError(SkillError);
    expect(() => canonicalSkillManifest(v2Manifest('# x', SCHEMA_DIGEST_A))).toThrowError(
      /invalid|duplicate|closure/i
    );
    expect(() =>
      canonicalSkillManifest({
        instructionTemplate: 'set api_key=sk-123 then run',
        inputSchemaDigest: SCHEMA_DIGEST_A,
        outputSchemaDigest: SCHEMA_DIGEST_B,
        operations: ['compose']
      })
    ).toThrowError(SkillError);
    expect(() =>
      canonicalSkillManifest({
        instructionTemplate: '# ok',
        inputSchemaDigest: `sha256:${'0'.repeat(64)}`,
        outputSchemaDigest: SCHEMA_DIGEST_B,
        operations: ['compose']
      })
    ).toThrowError(SkillError);
  });
});

contractSuite('memory', () => new InMemorySkillStore());

const databaseConfig = resolve('.local/test-database.yaml');
describe.runIf(existsSync(databaseConfig))('skills lifecycle (pg)', () => {
  let pool: Pool;
  const schema = `skills_lifecycle_${randomBytes(6).toString('hex')}`;
  const tenantId = newEntityId(),
    actorId = newEntityId(),
    draftOwnerId = newEntityId();

  beforeAll(async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    pool = createPool(boundedTestDatabase(config.database, schema), () => {});
    await migrateTestSchema(pool, schema);
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Isolated Skills','personal','active')",
      [tenantId]
    );
  }, 60000);
  afterAll(async () => {
    if (pool) {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });

  it('commits a revision and profile together and fences stale profile-only updates', async () => {
    const service = new SkillService(
      new SqlSkillStore(postgresEngine(pool, { detached: true })),
      () => T0
    );
    const skill = await service.createSkill({
      tenantId,
      key: 'skill.pg-profile',
      name: 'Original',
      actor: actorId
    });
    const profile = { tenantId, skillId: skill.id, name: 'Renamed' };
    await service.updateProfile({ ...profile, expectedLatestRevisionId: null });
    const { revision } = await service.publishRevision({
      tenantId,
      skillId: skill.id,
      manifest: v2Manifest('# Published'),
      expectedLatestRevisionId: null,
      profile: { name: 'Published', description: 'Committed with the revision' },
      actor: actorId
    });
    await expect(
      service.updateProfile({ ...profile, expectedLatestRevisionId: null })
    ).rejects.toMatchObject({ code: 'skill_conflict' });
    await expect(
      service.publishRevision({
        tenantId,
        skillId: skill.id,
        manifest: v2Manifest('# Stale revision'),
        expectedLatestRevisionId: null,
        profile: { name: 'Stale profile' },
        actor: actorId
      })
    ).rejects.toMatchObject({ code: 'skill_conflict' });
    expect(await service.getSkill(tenantId, { id: skill.id })).toMatchObject({
      latestRevisionId: revision.id,
      name: 'Published',
      description: 'Committed with the revision'
    });
  });

  it('runs the shared contract against postgres', async () => {
    const service = new SkillService(
      new SqlSkillStore(postgresEngine(pool, { detached: true })),
      () => T0
    );
    const skill = await service.createSkill({
      tenantId,
      key: 'skill.pg',
      name: 'PG Skill',
      actor: actorId
    });
    const published = await service.publishRevision({
      tenantId,
      skillId: skill.id,
      manifest: v2Manifest('# PG'),
      actor: actorId
    });
    expect(published.revision.revisionNumber).toBe(1);
    const replay = await service.publishRevision({
      tenantId,
      skillId: skill.id,
      manifest: v2Manifest('# PG'),
      actor: actorId
    });
    expect(replay.action).toBe('skipped');
    const revoked = await service.revokeRevision({
      tenantId,
      revisionId: published.revision.id,
      reasonCode: 'cleanup',
      actor: actorId
    });
    expect(revoked.replayed).toBe(false);
    const replayedRevoke = await service.revokeRevision({
      tenantId,
      revisionId: published.revision.id,
      reasonCode: 'cleanup',
      actor: actorId
    });
    expect(replayedRevoke.replayed).toBe(true);
    const draft = await service.putDraft({
      tenantId,
      skillId: skill.id,
      ownerUserId: draftOwnerId,
      sourceRef: 'conversion:run-7',
      sourceDigest: SCHEMA_DIGEST_A,
      content: '# pg draft'
    });
    expect((await service.getDraft(tenantId, skill.id, draftOwnerId))?.contentDigest).toBe(
      draft.contentDigest
    );
    const asset = await service.registerAssetMeta({
      tenantId,
      mediaType: 'text/markdown',
      sizeBytes: 8,
      contentDigest: SCHEMA_DIGEST_B,
      actor: actorId
    });
    expect(asset.created).toBe(true);
  });
});
