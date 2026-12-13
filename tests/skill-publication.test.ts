import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  InMemorySkillStore,
  SkillService,
  SkillPublicationService,
  sha256Digest,
  skillPublicationDigest,
  type SkillPublicationRevision,
  type SkillPublicationStore
} from '@keeco/skills';
import { skillPublicationResolver } from '@keeco/execution-plane';
import { openSqliteSkillPublicationStore } from './helpers/local-stores.js';

const schemaDigest = sha256Digest('fixture-schema');
function setup() {
  const skills = new SkillService(new InMemorySkillStore());
  const rows = new Map<string, SkillPublicationRevision>();
  const store: SkillPublicationStore = {
    async save(row) {
      rows.set(`${row.tenantId}:${row.revisionDigest}`, structuredClone(row));
    },
    async read(tenantId, digest) {
      return rows.get(`${tenantId}:${digest}`) ?? null;
    }
  };
  const publications = new SkillPublicationService(skills, store);
  const create = async (key: string, tenantId = 'personal') => {
    const skill = await skills.createSkill({ tenantId, key, name: key, actor: 'person' });
    const { revision } = await skills.publishRevision({
      tenantId,
      skillId: skill.id,
      actor: 'person',
      manifest: {
        instructionTemplate: 'Same exact content',
        operations: ['execute'],
        inputSchemaDigest: schemaDigest,
        outputSchemaDigest: schemaDigest
      }
    });
    return revision;
  };
  return { skills, publications, create, rows };
}

describe('exact Skill publication references', () => {
  it('distinguishes identical content, remains on the selected revision and never falls back after revocation', async () => {
    const { skills, publications, create, rows } = setup();
    const first = await create('first');
    const second = await create('second');
    expect(first.manifestDigest).toBe(second.manifestDigest);
    const a = await publications.capture('personal', first.id);
    const b = await publications.capture('personal', second.id);
    expect(a.revisionDigest).not.toBe(b.revisionDigest);
    expect(await publications.capture('personal', first.id)).toEqual(a);
    expect(rows.size).toBe(2);
    const resolver = skillPublicationResolver(publications, async () => true);
    const dependency = {
      id: 'logical-slot-not-a-skill-id',
      kind: 'skill',
      revisionDigest: a.revisionDigest
    };
    expect(
      await resolver.resolveDependencyRevision(
        { tenantId: 'personal', userId: 'person' },
        dependency
      )
    ).toEqual({ ...dependency, revisionId: first.id });
    await skills.revokeRevision({
      tenantId: 'personal',
      revisionId: first.id,
      actor: 'person',
      reasonCode: 'withdrawn'
    });
    await expect(publications.capture('personal', first.id)).rejects.toMatchObject({
      code: 'skill_revoked'
    });
    await expect(publications.resolve('personal', a.revisionDigest)).rejects.toMatchObject({
      code: 'skill_revoked'
    });
    await expect(
      resolver.resolveDependencyRevision({ tenantId: 'personal', userId: 'person' }, dependency)
    ).rejects.toMatchObject({ code: 'deployment_dependency_unresolved' });
    expect((await publications.resolve('personal', b.revisionDigest)).revisionId).toBe(second.id);
  });

  it('requires current workspace access and never resolves another space by digest', async () => {
    const { publications, create } = setup();
    const revision = await create('private');
    const pin = await publications.capture('personal', revision.id);
    const dependency = { id: 'instructions', kind: 'skill', revisionDigest: pin.revisionDigest };
    const denied = skillPublicationResolver(publications, async () => false);
    await expect(
      denied.resolveDependencyRevision({ tenantId: 'personal', userId: 'removed' }, dependency)
    ).rejects.toMatchObject({ code: 'deployment_dependency_unresolved' });
    await expect(publications.capture('team', revision.id)).rejects.toMatchObject({
      code: 'revision_not_found'
    });
    await expect(publications.resolve('team', pin.revisionDigest)).rejects.toMatchObject({
      code: 'revision_not_found'
    });
    const outage = skillPublicationResolver(publications, async () => {
      throw new Error('directory unavailable');
    });
    await expect(
      outage.resolveDependencyRevision({ tenantId: 'personal', userId: 'person' }, dependency)
    ).rejects.toMatchObject({ code: 'candidate_configuration_resolvers_unavailable' });
    await expect(
      denied.resolveDependencyRevision(
        { tenantId: 'personal', userId: 'person' },
        { ...dependency, kind: 'agent' }
      )
    ).rejects.toMatchObject({ code: 'candidate_configuration_resolvers_unavailable' });
  });

  it('will not publish ready metadata when v2 instruction bytes have no artifact authority', async () => {
    const { skills, publications, rows } = setup();
    const skill = await skills.createSkill({
      tenantId: 'personal',
      key: 'asset',
      name: 'Asset',
      actor: 'person'
    });
    const { revision } = await skills.publishRevision({
      tenantId: 'personal',
      skillId: skill.id,
      actor: 'person',
      manifest: {
        entry: 'SKILL.md',
        inputSchemaDigest: schemaDigest,
        outputSchemaDigest: schemaDigest,
        operations: ['execute'],
        assets: [
          {
            path: 'SKILL.md',
            kind: 'instruction',
            mediaType: 'text/markdown',
            contentDigest: sha256Digest('# Missing'),
            sizeBytes: 9
          }
        ]
      }
    });
    expect(revision.status).toBe('ready');
    await expect(publications.capture('personal', revision.id)).rejects.toMatchObject({
      code: 'skill_bytes_missing'
    });
    expect(rows.size).toBe(0);
  });
});

it('keeps publications recorded before the columns existed, across reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-skill-publication-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    const pin = {
      tenantId: 'personal',
      skillId: 'skill',
      revisionId: 'revision',
      sourceDigest: sha256Digest('source'),
      manifestDigest: sha256Digest('manifest'),
      entryContentDigest: sha256Digest('entry')
    };
    const legacy = { ...pin, revisionDigest: skillPublicationDigest(pin) };
    await db.migrate('skill-publications', 1, [
      {
        sql: 'CREATE TABLE skill_publication_revisions(tenant_id TEXT NOT NULL,revision_digest TEXT NOT NULL,facts TEXT NOT NULL,PRIMARY KEY(tenant_id,revision_digest))'
      }
    ]);
    await db.query('INSERT INTO skill_publication_revisions VALUES(?,?,?)', [
      legacy.tenantId,
      legacy.revisionDigest,
      JSON.stringify(legacy)
    ]);
    await openSqliteSkillPublicationStore(db);
    const store = await openSqliteSkillPublicationStore(db);
    expect(await store.read('personal', legacy.revisionDigest)).toEqual(legacy);
    expect(await store.read('other', legacy.revisionDigest)).toBeNull();
    await store.save(legacy);
    expect(await store.read('personal', legacy.revisionDigest)).toEqual(legacy);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
