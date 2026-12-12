import {
  ASSET_I18N_NAMESPACE,
  assetLocalization,
  assetLocalizationSchema,
  assetSearchText,
  documentAssetLocalization,
  localizedAsset,
  localizedAssetTags,
  mergeAssetLocalization,
  migrateAssetRecord,
  migratePresentation,
  normalizeAssetI18n
} from '@keeco/contracts';
import {
  InMemorySkillStore,
  SkillImportService,
  SkillService,
  openSqliteSkillStore,
  canonicalSkillManifest,
  sha256Digest
} from '@keeco/skills';
import { applyIdentitySqliteMigrations } from '@keeco/identity';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectPluginDisplay } from '../apps/api/src/plugin-display.js';
import { registerSkillRoutes } from '../apps/api/src/skill.js';

const translated = {
  name: 'project-files',
  description: 'Browse directories',
  i18n: {
    defaultLocale: 'zh-CN',
    translations: {
      'zh-CN': { name: '项目文件', description: '浏览目录' },
      en: { name: 'Project files', description: 'Browse directories' }
    }
  }
};

describe('asset localization', () => {
  it('uses the selected language, retains legacy fallbacks and searches both languages', () => {
    const asset = { ...translated };
    expect(localizedAsset(asset, 'en-US')).toEqual({
      name: 'Project files',
      description: 'Browse directories',
      summary: 'Browse directories'
    });
    expect(localizedAsset(asset, 'zh-CN')).toEqual({
      name: '项目文件',
      description: '浏览目录',
      summary: '浏览目录'
    });
    expect(localizedAsset(assetLocalization({ name: 'Legacy', nameEn: '' }), 'en-US').name).toBe(
      'Legacy'
    );
    expect(localizedAsset(assetLocalization({ nameZh: '仅有中文' }), 'en-US').name).toBe(
      '仅有中文'
    );
    expect(assetSearchText(asset)).toContain('project files');
    expect(assetSearchText(asset)).toContain('浏览目录');
    expect(assetLocalization({ name: 'legacy' })).toEqual({ name: 'legacy' });
    expect(() => assetLocalization({ nameZh: 42 })).toThrow();
    expect(assetLocalization({ name: null })).toEqual({});
    expect(() => assetLocalization({ name: 42 })).toThrow();
    expect(() => assetLocalization({ name: ['Legacy'] })).toThrow();
    expect(() => assetLocalization({ name: new Map([['en', 'English']]) })).toThrow();
    expect(() => assetLocalization({ name: { 'zh-CN': null } })).toThrow();
    expect(() => assetLocalization({ name: { unexpected: 'Legacy' } })).toThrow();
    expect(() => assetLocalization({ name: { title: 'Legacy' } })).toThrow();
    expect(() => assetLocalization({ name: { 'zh-CN': 42 } })).toThrow();

    const genericZh = assetLocalization({
      name: { zh: '通用名称', 'zh-CN': '', en: 'English' }
    });
    expect(genericZh.name).toBe('通用名称');
    expect(localizedAsset(genericZh, 'zh-CN').name).toBe('通用名称');

    const explicitZhTw = assetLocalization({
      name: { 'zh-TW': '臺灣名稱' },
      nameZh: '大陆名称'
    });
    expect(explicitZhTw.name).toBe('大陆名称');
    expect(localizedAsset(explicitZhTw, 'zh-CN').name).toBe('大陆名称');
    expect(localizedAsset(explicitZhTw, 'zh-TW').name).toBe('臺灣名稱');

    const explicitFr = assetLocalization({
      name: { 'fr-FR': 'Couleur' },
      nameZh: '颜色'
    });
    expect(explicitFr.name).toBe('颜色');
    expect(localizedAsset(explicitFr, 'fr-FR').name).toBe('Couleur');

    expect(assetLocalization({ name: { 'zh-TW': '臺灣名稱', 'zh-HK': '香港名稱' } }).name).toBe(
      assetLocalization({ name: { 'zh-HK': '香港名稱', 'zh-TW': '臺灣名稱' } }).name
    );

    const grandfathered = assetLocalization({
      name: { 'zh-CN': '现代', en_GB_oed: 'Classic English' }
    });
    expect(grandfathered.name).toBe('现代');
    expect(localizedAsset(grandfathered, 'en-GB-oed').name).toBe('Classic English');
    expect(localizedAsset(grandfathered, 'en_GB_oed').name).toBe('Classic English');
    expect(() => assetLocalization({ name: { 'en-US-US': 'Malformed' } })).toThrow();

    expect(
      normalizeAssetI18n({
        defaultLocale: 'en_GB_oed',
        translations: {
          'en-GB-oed': { name: 'Classic' },
          'EN-GB-OED': { summary: 'Summary' }
        }
      })
    ).toEqual({
      defaultLocale: 'en-GB-oed',
      translations: { 'en-GB-oed': { name: 'Classic', summary: 'Summary' } }
    });

    expect(assetLocalization({ name: { en: 'Office' }, nameEn: null })).toMatchObject({
      name: 'Office',
      i18n: { translations: { en: { name: 'Office' } } }
    });
    expect(assetLocalization({ name: { zh: '', en: 'English' }, nameZh: null })).toMatchObject({
      name: 'English',
      i18n: { translations: { 'zh-CN': { name: '' }, en: { name: 'English' } } }
    });
    expect(assetLocalization({ name: { 'en-GB': 'British' }, nameEn: null })).toMatchObject({
      name: 'British',
      i18n: { translations: { 'en-GB': { name: 'British' }, en: { name: 'British' } } }
    });
    expect(assetLocalization({ name: { zh_cn: '中文', 'zh-CN': '' } }).name).toBe('中文');
    expect(assetLocalization({ name: { 'zh-CN': '', zh_cn: '中文' } }).name).toBe('中文');

    const retainedGenericZh = assetLocalization({
      name: { zh: '通用名称', en: 'English' },
      i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { name: '' } } }
    });
    expect(localizedAsset(retainedGenericZh, 'zh-TW').name).toBe('通用名称');

    expect(
      assetLocalization({ name: { 'zh-Hans': '简体' }, nameZh: '' }).i18n?.translations['zh-CN']
        ?.name
    ).toBe('简体');
    expect(
      assetLocalization({ name: { 'en-GB': 'British' }, nameEn: '' }).i18n?.translations.en?.name
    ).toBe('British');

    const yueAsset = assetLocalization({
      name: { 'zh-CN': '中文', 'zh-yue-Hant-HK': '粵語' }
    });
    expect(localizedAsset(yueAsset, 'zh-yue-Hant-HK').name).toBe('粵語');
    expect(localizedAsset(yueAsset, 'yue-Hant-HK').name).toBe('粵語');
    expect(
      assetLocalization({ name: { 'zh-cmn-Hans-CN': '普通话' } }).i18n?.translations['zh-Hans-CN']
        ?.name
    ).toBe('普通话');
    expect(assetLocalization({ name: { 'zh-yue': '粵語' } }).i18n?.translations.yue?.name).toBe(
      '粵語'
    );
    expect(assetLocalization({ name: { 'zh-sjc': '邵将话' } }).i18n?.translations.sjc?.name).toBe(
      '邵将话'
    );
    expect(assetLocalization({ name: { 'sgn-lsb': 'Sign' } }).i18n?.translations.lsb?.name).toBe(
      'Sign'
    );
    expect(assetLocalization({ name: { 'sgn-rnb': 'Sign' } }).i18n?.translations.rnb?.name).toBe(
      'Sign'
    );
    for (const invalidTag of [
      'zh-foo',
      'zh-arb',
      'ar-yue',
      'ms-ind',
      'zh-eng-US',
      'zh-fra',
      'zh-foo-bar'
    ]) {
      expect(() => assetLocalization({ name: { [invalidTag]: 'Bad' } })).toThrow();
    }
    expect(
      normalizeAssetI18n({
        defaultLocale: 'zh-CN',
        translations: { 'zh-yue': { name: '粵語' }, yue: { name: '' } }
      }).translations.yue?.name
    ).toBe('粵語');
    expect(
      normalizeAssetI18n({
        defaultLocale: 'zh-CN',
        translations: { yue: { name: '' }, 'zh-yue': { name: '粵語' } }
      }).translations.yue?.name
    ).toBe('粵語');
    expect(() =>
      normalizeAssetI18n({
        defaultLocale: 'zh-CN',
        translations: { 'zh-yue': { name: 42 }, yue: { name: ' ' } }
      })
    ).toThrow();
    expect(() =>
      normalizeAssetI18n({
        defaultLocale: 'zh-CN',
        translations: { 'zh-yue': { name: 42 }, yue: { name: 'Cantonese' } }
      })
    ).toThrow();
    expect(() =>
      normalizeAssetI18n({
        defaultLocale: 'zh-CN',
        translations: { yue: { name: 'Cantonese' }, 'zh-yue': { name: 42 } }
      })
    ).toThrow();
    expect(() =>
      normalizeAssetI18n({
        defaultLocale: 'en-US',
        translations: { 'en-us': {}, 'en-US': { constructor: ' ' } }
      })
    ).toThrow();
    expect(() =>
      normalizeAssetI18n({
        defaultLocale: 'en-US',
        translations: { 'en-US': { constructor: ' ' }, 'en-us': {} }
      })
    ).toThrow();
    expect(() =>
      normalizeAssetI18n(
        JSON.parse('{"defaultLocale":"en-US","translations":{"__proto__":{"name":"x"}}}')
      )
    ).toThrow();
    expect(() =>
      normalizeAssetI18n(
        JSON.parse(
          '{"defaultLocale":"en-US","translations":{"en-us":{},"en-US":{"__proto__":" "}}}'
        )
      )
    ).toThrow();
    expect(
      normalizeAssetI18n({
        defaultLocale: 'en-US',
        translations: { 'en-us': {}, 'en-US': { toString: ' ' } }
      }).translations['en-US']
    ).toEqual({ toString: ' ' });
    expect(
      normalizeAssetI18n({
        defaultLocale: 'en-US',
        translations: { 'en-us': {}, 'en-US': { toString: 'Label' } }
      }).translations['en-US']
    ).toEqual({ toString: 'Label' });

    const blankExactWithRegional = assetLocalization({
      name: { 'zh-CN': '中文', en: '', 'en-GB': 'British' },
      nameEn: ''
    });
    expect(localizedAsset(blankExactWithRegional, 'en-US').name).toBe('British');

    const explicitEnOverRegional = assetLocalization({
      name: { 'en-GB': 'British' },
      nameEn: 'English'
    });
    expect(explicitEnOverRegional.name).toBe('English');
    expect(localizedAsset(explicitEnOverRegional, 'en').name).toBe('English');
    expect(localizedAsset(explicitEnOverRegional, 'en-GB').name).toBe('British');

    expect(
      migratePresentation({ title: { zh: 'Legacy', 'zh-CN': ' ' } }, ['title']).i18n?.translations[
        'zh-CN'
      ]?.title
    ).toBe('Legacy');
    expect(
      assetLocalization({ name: { zh: 'Legacy', 'zh-CN': ' ' } }).i18n?.translations['zh-CN']?.name
    ).toBe('Legacy');

    const blankPreferred = assetLocalization({
      name: { 'zh-CN': '中文', 'en-US': ' ', 'en-GB': 'Colour' }
    });
    expect(localizedAsset(blankPreferred, 'en').name).toBe('Colour');
    expect(localizedAsset(blankPreferred, 'en-US').name).toBe('Colour');

    const multiLocale = assetLocalization({
      name: { 'zh-cn': '颜色', 'en-US': 'Color', en_gb: 'Colour', 'fr-FR': 'Couleur' },
      summary: { 'zh-Hans': '简体摘要', 'en-GB': 'British summary' }
    });
    expect(multiLocale.name).toBe('颜色');
    expect(multiLocale.summary).toBe('简体摘要');
    expect(localizedAsset(multiLocale, 'en-GB')).toEqual({
      name: 'Colour',
      description: 'British summary',
      summary: 'British summary'
    });
    expect(localizedAsset(multiLocale, 'en-US').name).toBe('Color');
    expect(localizedAsset(multiLocale, 'en').name).toBe('Color');
    expect(localizedAsset(multiLocale, 'fr-FR').name).toBe('Couleur');

    const projectedMulti = projectPluginDisplay(
      'example',
      'color-plugin',
      {
        product: {
          name: { 'zh-CN': '颜色插件', 'en-US': 'Color', 'en-GB': 'Colour', 'fr-FR': 'Couleur' },
          summary: { 'zh-CN': '中文简介', 'en-GB': 'British summary' }
        }
      },
      'revision',
      'digest'
    );
    expect(
      localizedAsset(projectedMulti.product as Record<string, unknown>, 'en-GB')
    ).toMatchObject({ name: 'Colour', summary: 'British summary' });
    expect(localizedAsset(projectedMulti.product as Record<string, unknown>, 'fr-FR').name).toBe(
      'Couleur'
    );
  });

  it('preserves protocol extensions through plugin release projections', () => {
    const imported = documentAssetLocalization({
      name: translated.name,
      description: translated.description,
      extensions: { [ASSET_I18N_NAMESPACE]: { i18n: translated.i18n } }
    });
    const projected = projectPluginDisplay(
      'example',
      'files',
      { product: { name: 'files', ...imported } },
      'revision',
      'digest'
    );
    expect(projected.product).toMatchObject(translated);
    expect(projected.schemaVersion).toBe('keeco.plugin.display/v4');
    expect(
      projectPluginDisplay(
        'example',
        'legacy',
        { product: { name: 'Legacy' } },
        'revision',
        'digest'
      ).schemaVersion
    ).toBe('keeco.plugin.display/v4');
  });

  it('includes translations in new skill digests without altering old canonical documents', () => {
    const manifest = {
      instructionTemplate: 'Read the directory first.',
      inputSchemaDigest: sha256Digest('{}'),
      outputSchemaDigest: sha256Digest('{}'),
      operations: ['execute']
    };
    const old = canonicalSkillManifest(manifest);
    expect(canonicalSkillManifest({ ...manifest, ...assetLocalization({}) }).digest).toBe(
      old.digest
    );
    expect(old.body).not.toContain('nameZh');
    const bilingual = canonicalSkillManifest({ ...manifest, ...translated });
    expect(bilingual.manifest).toMatchObject(translated);
    expect(canonicalSkillManifest(bilingual.manifest).digest).toBe(bilingual.digest);
    expect(bilingual.digest).not.toBe(old.digest);
    expect(
      canonicalSkillManifest({
        ...bilingual.manifest,
        i18n: {
          ...translated.i18n,
          translations: { ...translated.i18n.translations, en: { name: 'Renamed' } }
        }
      }).digest
    ).not.toBe(bilingual.digest);
  });

  it('persists API edits across SQLite reopen and leaves the published snapshot unchanged', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-localization-'));
    let db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
    const app = Fastify();
    try {
      const service = new SkillService(await openSqliteSkillStore(db));
      registerSkillRoutes(app, {
        service,
        authorize: async () => true,
        resolveActor: () => ({ tenantId: 'isolated-owner', userId: 'author' })
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/skill',
        payload: {
          key: 'project.files',
          instruction: 'Read files.',
          ...translated
        }
      });
      expect(response.statusCode).toBe(201);
      const saved = response.json();
      expect(saved).toMatchObject(translated);
      const importer = new SkillImportService(
        service,
        async () =>
          `---\nname: imported\ndescription: Original\nmetadata:\n  ${ASSET_I18N_NAMESPACE}.i18n: '${JSON.stringify({ defaultLocale: 'zh-CN', translations: { 'zh-CN': { name: '导入技能' }, en: { name: 'Imported skill', description: 'An imported instruction' } } })}'\n---\nRead files.`
      );
      const imported = await importer.import('isolated-owner', 'author', {
        owner: 'example',
        slug: 'imported'
      });
      expect(await service.getSkill('isolated-owner', { id: imported.projectId })).toMatchObject({
        name: 'imported',
        i18n: { translations: { en: { name: 'Imported skill' } } }
      });
      expect(
        (await service.getRevision('isolated-owner', imported.revisionId)).manifest
      ).toMatchObject({ i18n: { translations: { en: { name: 'Imported skill' } } } });
      const revision = await service.getRevision('isolated-owner', saved.latestRevisionId);
      expect(revision.manifest).toMatchObject(translated);
      const update = await app.inject({
        method: 'POST',
        url: `/api/v1/skill/profile?id=${saved.id}`,
        payload: {
          i18n: {
            defaultLocale: 'zh-CN',
            translations: { en: { name: 'Renamed files', description: '' } }
          }
        }
      });
      expect(update.statusCode).toBe(200);
      expect(update.json()).toMatchObject({
        name: translated.name,
        description: translated.description,
        i18n: {
          translations: {
            en: { name: 'Renamed files', description: '' },
            'zh-CN': translated.i18n.translations['zh-CN']
          }
        }
      });
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/skill/profile?id=${saved.id}`,
            payload: { nameZh: 1 }
          })
        ).statusCode
      ).toBe(400);
      await app.close();
      await db.close();
      db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
      const reopened = new SkillService(await openSqliteSkillStore(db));
      expect(await reopened.getSkill('isolated-owner', { id: saved.id })).toMatchObject({
        name: translated.name,
        i18n: { translations: { en: { name: 'Renamed files' } } }
      });
      expect(await reopened.getRevision('isolated-owner', revision.id)).toEqual(revision);
      await expect(reopened.getSkill('another-owner', { id: saved.id })).rejects.toMatchObject({
        code: 'skill_not_found'
      });
    } finally {
      await app.close();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it('upgrades a system skill with translations through a new immutable revision', async () => {
  const { InMemorySkillStore, upsertInstructionSkill } = await import('@keeco/skills');
  const service = new SkillService(new InMemorySkillStore());
  const input = {
    tenantId: 'isolated-owner',
    actor: 'system:localization',
    key: 'builtin.localized',
    name: 'Original',
    description: 'Original description',
    instruction: 'Read authorized files.'
  };
  const old = await upsertInstructionSkill(service, input);
  const revision = await service.getRevision(input.tenantId, old.latestRevisionId!);
  const next = await upsertInstructionSkill(service, { ...input, ...translated });
  expect(next.id).toBe(old.id);
  expect(next).toMatchObject(translated);
  expect(next.latestRevisionId).not.toBe(old.latestRevisionId);
  expect(await service.getRevision(input.tenantId, revision.id)).toEqual(revision);
  expect(
    (await upsertInstructionSkill(service, { ...input, ...translated })).latestRevisionId
  ).toBe(next.latestRevisionId);
});

it('removes old mutable fields, is idempotent and rejects old fields on new profile writes', () => {
  const old = {
    id: 'stable',
    name: 'original',
    nameZh: '名称',
    nameEn: 'Name',
    description: '原说明',
    originalText: { summary: '摘要' }
  };
  const migrated = migrateAssetRecord(old);
  expect(migrated).toEqual({
    id: 'stable',
    name: 'original',
    description: '原说明',
    summary: '摘要',
    i18n: {
      defaultLocale: 'zh-CN',
      translations: { 'zh-CN': { name: '名称' }, en: { name: 'Name' } }
    }
  });
  expect(migrateAssetRecord(migrated)).toEqual(migrated);
  expect(() => assetLocalizationSchema.parse({ nameZh: '旧字段' })).toThrow();
  expect(
    mergeAssetLocalization(migrated, {
      i18n: { defaultLocale: 'zh-CN', translations: { en: { name: '' } } }
    }).name
  ).toBe('original');
  expect(
    migratePresentation({ title: { 'zh-CN': '标题', 'en-US': 'Title US', 'en-GB': 'Title UK' } }, [
      'title'
    ])
  ).toEqual({
    title: '标题',
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { title: '标题' },
        'en-US': { title: 'Title US' },
        'en-GB': { title: 'Title UK' },
        en: { title: 'Title US' }
      }
    }
  });
  expect(() => migratePresentation({ title: 42 }, ['title'])).toThrow();
});

it('converts a legacy SQLite skill state into rows once, keeping its revisions and its source', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-skill-text-upgrade-'));
  const path = join(directory, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const memory = new InMemorySkillStore();
    const skill = await new SkillService(memory).createFromInstruction({
      instruction: 'Read authorized files.',
      tenantId: 'migration-owner',
      key: 'legacy',
      name: '旧技能',
      description: '旧描述',
      actor: 'author'
    });
    const snapshot = JSON.parse(JSON.stringify(memory.snapshot()));
    const record = snapshot.skills.find(([id]: [string, unknown]) => id === skill.id)[1];
    record.name = '旧技能';
    record.nameEn = 'Legacy skill';
    record.description = '旧描述';
    const original = JSON.stringify(snapshot);
    await db.migrate('skills', 1, [
      {
        sql: 'CREATE TABLE skill_owner_state(tenant_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state TEXT NOT NULL)'
      }
    ]);
    await db.query('INSERT INTO skill_owner_state VALUES(?,?,?)', ['migration-owner', 4, original]);
    const revisions = JSON.parse(
      JSON.stringify(await memory.listRevisions('migration-owner', skill.id))
    );
    for (const _open of ['first', 'second']) {
      const store = await openSqliteSkillStore(db);
      const migrated = (await store.getSkill('migration-owner', { id: skill.id }))!;
      expect(migrated.name).toBe('旧技能');
      expect(migrated.i18n?.translations.en?.name).toBe('Legacy skill');
      expect(migrated).not.toHaveProperty('nameEn');
      expect(
        JSON.parse(JSON.stringify(await store.listRevisions('migration-owner', skill.id)))
      ).toMatchObject(revisions);
      expect(
        (await db.query('SELECT tenant_id,revision,state FROM skill_relational_sources')).rows
      ).toEqual([{ tenant_id: 'migration-owner', revision: 4, state: original }]);
      expect((await db.query('SELECT * FROM skill_owner_state')).rows).toEqual([
        { tenant_id: 'migration-owner', revision: 5 }
      ]);
      await db.close();
      db = await SqliteDatabase.open(path);
    }
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('reads canonical skill columns for execution snapshots and marks organization skills', async () => {
  const { createSkillMetadataSource } =
    await import('../packages/execution-plane/src/session-advance.js');
  const directory = await mkdtemp(join(tmpdir(), 'keeco-skill-metadata-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  try {
    await applyIdentitySqliteMigrations(db);
    const service = new SkillService(await openSqliteSkillStore(db));
    const created = new Date().toISOString();
    await db.query(
      "INSERT INTO identity_tenants (id, name, kind, status, created_at) VALUES ('organization', '', 'organization', 'active', ?), ('personal', '', 'personal', 'active', ?)",
      [created, created]
    );
    const enterprise = await service.createSkill({
      tenantId: 'organization',
      key: 'project.files',
      actor: 'author',
      ...translated
    });
    const personal = await service.createSkill({
      tenantId: 'personal',
      key: 'project.files',
      actor: 'author',
      ...translated
    });
    const source = createSkillMetadataSource(sqliteEngine(db));
    const described = await source.describe('organization', [
      enterprise.id,
      enterprise.id,
      personal.id
    ]);
    expect([...described.keys()]).toEqual([enterprise.id]);
    expect(described.get(enterprise.id)).toEqual({ ...translated, enterpriseProvided: true });
    expect((await source.describe('personal', [personal.id])).get(personal.id)).toEqual({
      ...translated,
      enterpriseProvided: false
    });
    expect((await source.describe('personal', [])).size).toBe(0);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('uses category metadata without treating operation permissions as tags', () => {
  const source = {
    operations: ['execute', 'delete'],
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { 'tags.0': '会议', 'tags.1': '办公', 'tags.2': '会议' },
        en: { 'tags.0': 'Meetings', 'tags.1': 'Office' }
      }
    }
  };
  const before = structuredClone(source);
  expect(localizedAssetTags(source, 'en-US')).toEqual([
    { value: '会议', label: 'Meetings' },
    { value: '办公', label: 'Office' }
  ]);
  expect(localizedAssetTags(source, 'zh-CN').map((tag) => tag.value)).toEqual(['会议', '办公']);
  expect(localizedAssetTags({ operations: ['execute'] }, 'en')).toEqual([]);
  expect(localizedAssetTags({ tags: ['写作', '', '写作'] }, 'zh-CN')).toEqual([
    { value: '写作', label: '写作' }
  ]);
  expect(source).toEqual(before);
});
