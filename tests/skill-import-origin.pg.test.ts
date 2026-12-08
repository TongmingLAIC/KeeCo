import { dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlSkillStore, SkillImportService, SkillService } from '@keeco/skills';
import type { Pool } from 'pg';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const tenantId = 'import-origin';
const importedBody = '---\nname: imported\ndescription: Original\n---\nRead files.';

describePg('skill import origin (pg)', () => {
  it('persists import provenance through migration 0393 and survives revocation triggers', async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing PG test configuration');
    const schema = 'skill_import_origin_' + randomBytes(8).toString('hex');
    const pool: Pool = createPool({ ...config.database, schema, maxConnections: 4 }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrate(pool, resolve('migrations'), schema);

    const service = new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })));
    const importer = new SkillImportService(service, async () => importedBody);
    const registered = await importer.import(tenantId, 'author', {
      owner: 'example',
      slug: 'pg-import'
    });

    const reopened = new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })));
    const revision = await reopened.getRevision(tenantId, registered.revisionId);
    expect(revision.importedSource).toMatchObject({
      schemaVersion: 1,
      market: 'github',
      sourceUrl: 'https://raw.githubusercontent.com/example/pg-import/main/SKILL.md',
      sourceDigest: registered.sourceDigest
    });

    await service.revokeRevision({
      tenantId,
      revisionId: registered.revisionId,
      reasonCode: 'superseded',
      actor: 'author'
    });
    expect((await reopened.getRevision(tenantId, registered.revisionId)).revoked).toBe(true);
    expect(
      (await reopened.getRevision(tenantId, registered.revisionId)).importedSource?.market
    ).toBe('github');

    await expect(
      pool.query(`UPDATE skill_revisions SET imported_source='"forged"'::jsonb WHERE id=$1`, [
        registered.revisionId
      ])
    ).rejects.toThrow(/skill_imported_source_immutable/);
  });
});
