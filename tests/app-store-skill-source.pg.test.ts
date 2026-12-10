import { pgAppStoreInstallations } from './helpers/app-store-pg.js';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { beforeAll, afterAll } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlSkillStore, SqlSkillPublicationStore } from '@keeco/skills';
import { SqlAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { skillStoreSourceContract } from './helpers/app-store-skill-source.js';
const schema = `store_skill_${randomBytes(6).toString('hex')}`;
let pool: Pool;
beforeAll(async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Real isolated PostgreSQL required');
  pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  await migrate(pool, resolve('migrations'), schema);
}, 60000);
afterAll(async () => {
  if (pool) {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
});
skillStoreSourceContract(async () => ({
  async seedTenant(tenantId) {
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Isolated Skill owner','personal','active')",
      [tenantId]
    );
  },
  store: new SqlSkillStore(postgresEngine(pool, { detached: true })),
  pins: new SqlSkillPublicationStore(postgresEngine(pool, { detached: true })),
  catalog: new SqlAppStoreCatalog(postgresEngine(pool)),
  installations: pgAppStoreInstallations(pool),
  async failRevision(enabled) {
    await pool.query('DROP TRIGGER IF EXISTS fail_skill_revision ON skill_revisions');
    if (enabled) {
      await pool.query(
        "CREATE OR REPLACE FUNCTION fail_skill_revision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated_revision_failure'; END $$"
      );
      await pool.query(
        'CREATE TRIGGER fail_skill_revision BEFORE INSERT ON skill_revisions FOR EACH ROW EXECUTE FUNCTION fail_skill_revision()'
      );
    }
  },
  async tamper(tenantId, revisionId, author) {
    // Verifier defense against deliberate corruption, independently of the
    // enabled persistence-guard tests below. DDL is transactional/schema-local.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'ALTER TABLE skill_revisions DISABLE TRIGGER skill_native_revision_immutable'
      );
      if (author)
        await client.query(
          "UPDATE skill_revisions SET native_build=jsonb_set(native_build,'{author,id}',$3::jsonb) WHERE tenant_id=$1 AND id=$2",
          [tenantId, revisionId, JSON.stringify(author)]
        );
      else
        await client.query(
          `UPDATE skill_revisions SET manifest=jsonb_set(manifest,'{instructionTemplate}','"Tampered instruction."'::jsonb) WHERE tenant_id=$1 AND id=$2`,
          [tenantId, revisionId]
        );
      await client.query(
        'ALTER TABLE skill_revisions ENABLE TRIGGER skill_native_revision_immutable'
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },
  async failPublication(enabled) {
    await pool.query(
      'DROP TRIGGER IF EXISTS fail_skill_publication ON plugin_resource_publication_admissions'
    );
    if (enabled) {
      await pool.query(
        "CREATE OR REPLACE FUNCTION fail_skill_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated_publication_failure'; END $$"
      );
      await pool.query(
        'CREATE TRIGGER fail_skill_publication BEFORE INSERT ON plugin_resource_publication_admissions FOR EACH ROW EXECUTE FUNCTION fail_skill_publication()'
      );
    }
  },
  async close() {}
}));

import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SkillService, type SkillManifest } from '@keeco/skills';

it('locks original native provenance and its immutable bindings while ordinary authoring and revocation remain writable', async () => {
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const principal = {
    kind: 'account' as const,
    accountId: newEntityId(),
    scope,
    proof: { kind: 'session' as const, sessionId: newEntityId() }
  };
  const skills = new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })));
  const native = await skills.createNativeFromInstruction(principal, {
    tenantId: scope.tenantId,
    actor: scope.userId,
    name: 'Guarded',
    instruction: 'Original instruction.'
  });
  const revision = await skills.getRevision(scope.tenantId, native.latestRevisionId!);
  const denied = { code: '23514' };
  const creation = JSON.stringify(native.creation),
    build = JSON.stringify(revision.nativeBuild);
  const legacy = await skills.createFromInstruction({
    tenantId: scope.tenantId,
    actor: scope.userId,
    name: 'Legacy unproven',
    instruction: 'Legacy text.'
  });
  const legacyRevision = legacy.latestRevisionId!;
  // Rows predating0365 have SQL NULL, while generic current writers use JSON null.
  // Neither representation may be converted into a trusted origin/build later.
  const sqlNullSkill = newEntityId(),
    sqlNullRevision = newEntityId();
  await pool.query(
    "INSERT INTO skills(id,tenant_id,key,name,description,created_by) SELECT $2,tenant_id,'sql.null.origin',name,description,created_by FROM skills WHERE id=$1",
    [legacy.id, sqlNullSkill]
  );
  await pool.query(
    'INSERT INTO skill_revisions(id,tenant_id,skill_id,revision_number,status,manifest,manifest_digest,source_digest,created_by) SELECT $2,tenant_id,$3,1,status,manifest,manifest_digest,source_digest,created_by FROM skill_revisions WHERE id=$1',
    [legacyRevision, sqlNullRevision, sqlNullSkill]
  );
  expect(
    (
      await pool.query('SELECT creation_evidence IS NULL AS absent FROM skills WHERE id=$1', [
        sqlNullSkill
      ])
    ).rows[0].absent
  ).toBe(true);
  expect(
    (
      await pool.query('SELECT native_build IS NULL AS absent FROM skill_revisions WHERE id=$1', [
        sqlNullRevision
      ])
    ).rows[0].absent
  ).toBe(true);
  await expect(
    pool.query('UPDATE skills SET creation_evidence=$2::jsonb WHERE id=$1', [
      sqlNullSkill,
      creation
    ])
  ).rejects.toMatchObject(denied);
  await expect(
    pool.query('UPDATE skill_revisions SET native_build=$2::jsonb WHERE id=$1', [
      sqlNullRevision,
      build
    ])
  ).rejects.toMatchObject(denied);
  await expect(
    pool.query('DELETE FROM skill_revisions WHERE id=$1', [sqlNullRevision])
  ).rejects.toMatchObject(denied);

  await expect(
    pool.query('UPDATE skills SET creation_evidence=$2::jsonb WHERE id=$1', [legacy.id, creation])
  ).rejects.toMatchObject(denied);
  await expect(
    pool.query('UPDATE skill_revisions SET native_build=$2::jsonb WHERE id=$1', [
      legacyRevision,
      build
    ])
  ).rejects.toMatchObject(denied);
  for (const value of [
    null,
    'null',
    JSON.stringify({ ...native.creation, creator: { kind: 'account', id: newEntityId() } })
  ])
    await expect(
      pool.query('UPDATE skills SET creation_evidence=$2::jsonb WHERE id=$1', [native.id, value])
    ).rejects.toMatchObject(denied);
  for (const value of [
    null,
    'null',
    JSON.stringify({ ...revision.nativeBuild, author: { kind: 'account', id: newEntityId() } })
  ])
    await expect(
      pool.query('UPDATE skill_revisions SET native_build=$2::jsonb WHERE id=$1', [
        revision.id,
        value
      ])
    ).rejects.toMatchObject(denied);
  const skillChanges = [
    ['id', newEntityId()],
    ['tenant_id', newEntityId()],
    ['key', 'rewritten.key'],
    ['created_by', newEntityId()],
    ['created_at', '2000-01-01T00:00:00Z']
  ];
  for (const [field, value] of skillChanges)
    await expect(
      pool.query('UPDATE skills SET ' + field + '=$2 WHERE id=$1', [native.id, value])
    ).rejects.toMatchObject(denied);
  const revisionChanges = [
    ['id', newEntityId()],
    ['tenant_id', newEntityId()],
    ['skill_id', legacy.id],
    ['revision_number', 99],
    ['created_by', newEntityId()],
    ['created_at', '2000-01-01T00:00:00Z'],
    ['manifest_digest', 'sha256:' + 'a'.repeat(64)],
    ['source_digest', 'sha256:' + 'b'.repeat(64)],
    [
      'manifest',
      JSON.stringify({ ...(revision.manifest as object), instructionTemplate: 'Changed bytes.' })
    ],
    ['reason_codes', '["changed"]']
  ];
  for (const [field, value] of revisionChanges)
    await expect(
      pool.query('UPDATE skill_revisions SET ' + field + '=$2 WHERE id=$1', [revision.id, value])
    ).rejects.toMatchObject(denied);
  await expect(
    pool.query(
      "UPDATE skill_revisions SET status='needs_resolution',manifest=NULL,manifest_digest=NULL WHERE id=$1",
      [revision.id]
    )
  ).rejects.toMatchObject(denied);
  await expect(
    pool.query('DELETE FROM skill_revisions WHERE id=$1', [revision.id])
  ).rejects.toMatchObject(denied);
  const empty = await skills.createSkill({
    tenantId: scope.tenantId,
    actor: scope.userId,
    name: 'Retained legacy',
    key: 'legacy.retained'
  });
  await expect(pool.query('DELETE FROM skills WHERE id=$1', [empty.id])).rejects.toMatchObject(
    denied
  );
  // No-op updates are not erasures and do not block legitimate upsert-style callers.
  await pool.query('UPDATE skills SET creation_evidence=creation_evidence WHERE id=$1', [
    native.id
  ]);
  await pool.query('UPDATE skill_revisions SET native_build=native_build WHERE id=$1', [
    revision.id
  ]);
  const updated = await skills.updateProfile({
    tenantId: scope.tenantId,
    skillId: native.id,
    name: 'Updated profile'
  });
  expect(updated.creation).toEqual(native.creation);
  await skills.archiveSkill(scope.tenantId, native.id);
  await skills.restoreSkill(scope.tenantId, native.id);
  const appended = await skills.publishNativeRevision(principal, {
    tenantId: scope.tenantId,
    actor: scope.userId,
    skillId: native.id,
    manifest: {
      ...(revision.manifest as SkillManifest),
      instructionTemplate: 'Second complete instruction.'
    }
  });
  expect(appended.action).toBe('created');
  await expect(
    pool.query(
      "UPDATE skill_revisions SET native_build=jsonb_set(native_build,'{author,id}',$2::jsonb) WHERE id=$1",
      [appended.revision.id, JSON.stringify(newEntityId())]
    )
  ).rejects.toMatchObject(denied);
  expect(appended.revision.nativeBuild?.predecessorRevisionId).toBe(revision.id);
  expect((await skills.getSkill(scope.tenantId, { id: native.id })).latestRevisionId).toBe(
    appended.revision.id
  );
  expect(
    (
      await skills.revokeRevision({
        tenantId: scope.tenantId,
        revisionId: appended.revision.id,
        actor: scope.userId,
        reasonCode: 'revoked'
      })
    ).replayed
  ).toBe(false);
  expect((await skills.getRevision(scope.tenantId, appended.revision.id)).revoked).toBe(true);
  await expect(
    pool.query('UPDATE skill_revisions SET revoked=false WHERE id=$1', [appended.revision.id])
  ).rejects.toMatchObject(denied);
  expect(
    (
      await skills.revokeRevision({
        tenantId: scope.tenantId,
        revisionId: appended.revision.id,
        actor: scope.userId,
        reasonCode: 'revoked'
      })
    ).replayed
  ).toBe(true);
});
