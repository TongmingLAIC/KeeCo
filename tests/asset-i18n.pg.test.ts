import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlSkillStore, SkillService } from '@keeco/skills';
import { SqlTags } from '../apps/api/src/storage/tag-store.js';
import { localizedAssetField } from '@keeco/contracts';
import { SqlTagUsageReader } from '@keeco/tags';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
const configPath = resolve('.local/test-database.yaml');
it.skipIf(!existsSync(configPath))(
  'migrates real-format asset rows with a recovery copy and retains translations in partial SQL edits',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database unavailable');
    const schema = `asset_i18n_${newEntityId().replaceAll('-', '')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const directory = await mkdtemp(join(tmpdir(), 'keeco-i18n-migrations-'));
    try {
      for (const file of await readdir(resolve('migrations')))
        if (/^\d+.*\.sql$/.test(file) && file < '0306_')
          await symlink(resolve('migrations', file), join(directory, file));
      await migrate(pool, directory, schema);
      const id = newEntityId(),
        owner = newEntityId(),
        actor = newEntityId();
      const oldName = { zh: '文件技能', en: 'File skill' },
        oldDescription = { zh: '说明', en: 'Description' };
      await pool.query(
        'INSERT INTO skills(id,tenant_id,key,name,description,created_by) VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6)',
        [id, owner, 'read-files', JSON.stringify(oldName), JSON.stringify(oldDescription), actor]
      );
      await migrateTestSchema(pool, schema);
      const service = new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })));
      const migrated = await service.getSkill(owner, { id });
      expect(migrated).toMatchObject({
        id,
        name: '文件技能',
        description: '说明',
        i18n: {
          defaultLocale: 'zh-CN',
          translations: { en: { name: 'File skill', description: 'Description' } }
        }
      });
      expect(
        (
          await pool.query(
            'SELECT original FROM asset_i18n_migration_backup WHERE source_table=$1 AND entity_id=$2',
            ['skills', id]
          )
        ).rows[0].original.name
      ).toEqual(oldName);
      await service.updateProfile({
        tenantId: owner,
        skillId: id,
        i18n: { defaultLocale: 'en', translations: { en: { name: 'New name' } } }
      });
      await service.updateProfile({
        tenantId: owner,
        skillId: id,
        description: 'New standard description'
      });
      const updated = await service.getSkill(owner, { id });
      expect(updated.name).toBe('文件技能');
      expect(updated.i18n?.defaultLocale).toBe('en');
      expect(updated.i18n?.translations.en).toEqual({
        name: 'New name',
        description: 'Description'
      });
      expect(localizedAssetField(updated, 'name', 'fr')).toBe('New name');
      const tags = new SqlTags(
        postgresEngine(pool, { detached: true }),
        new SqlTagUsageReader(postgresEngine(pool, { detached: true }))
      );
      const tag = await tags.create({
        label: 'files',
        description: 'Files',
        i18n: migrated.i18n,
        iconKey: '',
        avatarUrl: '',
        badge: '',
        colorTheme: 'system',
        colorHex: '',
        type: 'general',
        status: 'active',
        sortOrder: 0
      });
      const patched = await tags.update(tag.id, {
        i18n: {
          defaultLocale: 'en',
          translations: { en: { label: 'File tag' }, 'zh-CN': { label: '文件标签' } }
        }
      });
      expect(patched.label).toBe('files');
      expect(localizedAssetField(patched, 'label', 'ja')).toBe('File tag');
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
  30000
);
