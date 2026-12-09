import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteSkillStore } from '@keeco/skills';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import { skillStoreSourceContract } from './helpers/app-store-skill-source.js';
import { openSqliteSkillPublicationStore } from './helpers/local-stores.js';
skillStoreSourceContract(async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-skill-source-contract-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  return {
    store: await openSqliteSkillStore(db),
    pins: await openSqliteSkillPublicationStore(db),
    catalog: await openSqliteAppStoreCatalog(db),
    installations: await openSqliteAppStoreInstallations(db),
    async failRevision(enabled) {
      await db.query('DROP TRIGGER IF EXISTS fail_skill_revision');
      if (enabled)
        await db.query(
          "CREATE TRIGGER fail_skill_revision BEFORE INSERT ON skill_revisions BEGIN SELECT RAISE(ABORT,'isolated_revision_failure'); END"
        );
    },
    async tamper(tenantId, revisionId, author) {
      await db.query(
        author
          ? "UPDATE skill_revisions SET native_build=json_set(native_build,'$.author.id',?) WHERE tenant_id=? AND id=?"
          : "UPDATE skill_revisions SET manifest=json_set(manifest,'$.instructionTemplate','Tampered instruction.') WHERE tenant_id=? AND id=?",
        author ? [author, tenantId, revisionId] : [tenantId, revisionId]
      );
    },
    async failPublication(enabled) {
      await db.query('DROP TRIGGER IF EXISTS fail_skill_publication');
      if (enabled)
        await db.query(
          "CREATE TRIGGER fail_skill_publication BEFORE INSERT ON plugin_resource_publication_admissions BEGIN SELECT RAISE(ABORT,'isolated_publication_failure'); END"
        );
    },
    async close() {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
});
