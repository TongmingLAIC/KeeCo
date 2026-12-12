import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { InMemoryDocumentStore } from '@keeco/document';
import {
  ComputeHost,
  OfficeService,
  OfficeServiceError,
  builtinTemplateManifest
} from '@keeco/office';
import { firstPartyOfficeAuthorizer } from '@keeco/plugins/documents';
import { SqliteDatabase } from '@keeco/storage';
import {
  applyCommands,
  attr,
  deckFromTheme,
  inspectDocument,
  officeThemePackage,
  openDocument,
  parseXml,
  parseZip,
  THEME_LAYOUTS,
  walkElements
} from '@keeco/office-kernel';
import {
  MemoryTemplateBlobs,
  OFFICE_TEMPLATE_ACTOR,
  memoryOfficeTemplateCatalog,
  localTemplateBlobs
} from '../../packages/plugins/src/modules/office/template-catalog.js';
import { templatePartFailures } from '../../packages/plugins/src/modules/office/evaluation.js';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import {
  buildRenderTree,
  type DisplayItem
} from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { sqliteOfficeTemplateCatalog } from '../helpers/local-stores.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const actor = (tenantId: string, userId = newEntityId()) => ({ tenantId, userId });

it('keeps a personal template pin after revoke and remembers the created document', async () => {
  const blobs = new MemoryTemplateBlobs();
  const catalog = memoryOfficeTemplateCatalog({ blobs });
  const person = actor(newEntityId());
  const saved = await catalog.save({
    actor: person,
    key: 'weekly',
    name: '周报',
    format: 'pptx',
    kind: 'template',
    bytes: officeThemePackage('briefing'),
    tags: ['report']
  });
  expect(await catalog.list(person, { format: 'pptx', tag: 'report' })).toHaveLength(1);
  const resolved = await catalog.resolve(person, { templateId: saved.templateId });
  expect(resolved.source.digest).toBe(saved.digest);
  const documentId = newEntityId();
  await catalog.recordUse(person, documentId, resolved.source);
  await catalog.revoke(person, saved.revisionId);
  await expect(catalog.resolve(person, { templateId: saved.templateId })).rejects.toBeInstanceOf(
    OfficeServiceError
  );
  await blobs.releaseUnretained();
  expect((await catalog.readUse(person, documentId))?.digest).toBe(saved.digest);
  await expect(blobs.get(person.tenantId, `blob:${saved.digest.slice(7)}`)).resolves.toBeInstanceOf(
    Uint8Array
  );
});

it('lists a still-visible historical revision and excludes revoked or unrelated revisions', async () => {
  const catalog = memoryOfficeTemplateCatalog({});
  const person = actor(newEntityId());
  const input = {
    actor: person,
    key: 'quarter',
    name: 'Quarter',
    format: 'pptx' as const,
    kind: 'theme' as const,
    tags: ['quarter'],
    bytes: officeThemePackage('briefing')
  };
  const old = await catalog.save(input);
  const latest = await catalog.save({ ...input, bytes: officeThemePackage('launch') });
  const pins = new Map([[old.templateId, old.revisionId]]);
  const filter = { tag: 'quarter' };
  expect(await catalog.list(person, filter)).toEqual([latest]);
  expect(await catalog.list(person, filter, pins)).toEqual([old]);
  expect(await catalog.list(actor(person.tenantId), filter, pins)).toEqual([]);
  expect(await catalog.list(person, filter, new Map([[old.templateId, newEntityId()]]))).toEqual(
    []
  );
  await catalog.revoke(person, old.revisionId);
  expect(await catalog.list(person, filter, pins)).toEqual([]);
});

it('hides an enterprise template after the member leaves and keeps the document source', async () => {
  const personal = newEntityId();
  const enterprise = newEntityId();
  const member = actor(personal);
  const admin = actor(enterprise);
  let linked = true;
  const catalog = memoryOfficeTemplateCatalog({
    visibleTenants: async (current) =>
      current.tenantId === personal && linked ? [personal, enterprise] : [current.tenantId]
  });
  const saved = await catalog.save({
    actor: admin,
    key: 'notice',
    name: '通知',
    format: 'docx',
    kind: 'template',
    bytes: new Uint8Array([1, 2, 3, 4]),
    manifestStatus: 'pending'
  });
  await expect(catalog.resolve(member, { templateId: saved.templateId })).rejects.toMatchObject({
    code: 'permission_denied'
  });
  await catalog.confirm(admin, saved.revisionId);
  const resolved = await catalog.resolve(member, { templateId: saved.templateId });
  const documentId = newEntityId();
  await catalog.recordUse(member, documentId, resolved.source);
  linked = false;
  expect(await catalog.list(member, { source: 'enterprise' })).toEqual([]);
  await expect(catalog.resolve(member, { templateId: saved.templateId })).rejects.toMatchObject({
    code: 'not_found'
  });
  expect((await catalog.readUse(member, documentId))?.templateId).toBe(saved.templateId);
});

it('reloads sqlite template rows and pinned bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-office-templates-'));
  roots.push(root);
  const person = actor(newEntityId());
  const first = await SqliteDatabase.open(join(root, 'templates.sqlite'));
  const catalog = await sqliteOfficeTemplateCatalog(first, localTemplateBlobs(first));
  const saved = await catalog.save({
    actor: person,
    key: 'sheet',
    name: '表',
    format: 'xlsx',
    kind: 'template',
    bytes: new Uint8Array([9, 8, 7]),
    manifestStatus: 'confirmed'
  });
  await first.close();
  const second = await SqliteDatabase.open(join(root, 'templates.sqlite'));
  const reopened = await sqliteOfficeTemplateCatalog(second, localTemplateBlobs(second));
  expect(saved.updatedAt).toEqual(expect.any(String));
  expect(await reopened.list(person, { format: 'xlsx', source: 'personal' })).toMatchObject([
    { templateId: saved.templateId, sizeBytes: 3, updatedAt: saved.updatedAt }
  ]);
  const resolved = await reopened.resolve(person, { templateId: saved.templateId });
  expect(resolved.bytes).toEqual(new Uint8Array([9, 8, 7]));
  await second.close();
});

it('records confirmed page purposes on a new revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-office-templates-'));
  roots.push(root);
  const db = await SqliteDatabase.open(join(root, 'templates.sqlite'));
  const catalog = await sqliteOfficeTemplateCatalog(db, localTemplateBlobs(db));
  const person = actor(newEntityId());
  const saved = await catalog.save({
    actor: person,
    key: 'draft.deck',
    name: '草稿',
    format: 'pptx',
    kind: 'template',
    bytes: new Uint8Array([1, 2, 3]),
    manifest: JSON.stringify({
      format: 'pptx',
      pages: [
        { order: 1, purpose: null, titleElementId: 't1' },
        { order: 2, purpose: null, titleElementId: 't2' }
      ]
    }),
    manifestStatus: 'pending'
  });
  const confirmed = await catalog.confirmTemplate(person, saved.revisionId, [
    { order: 1, purpose: '封面' },
    { order: 2, purpose: '目录' }
  ]);
  expect(confirmed.revisionId).not.toBe(saved.revisionId);
  expect(confirmed.manifestStatus).toBe('confirmed');
  const rows = (
    await db.query(
      'SELECT manifest, manifest_status FROM office_template_revisions ORDER BY revision_number'
    )
  ).rows as { manifest: string; manifest_status: string }[];
  expect(JSON.parse(String(rows[0]?.manifest)).pages[0].purpose).toBeNull();
  expect(rows[0]?.manifest_status).toBe('pending');
  expect(
    JSON.parse(String(rows[1]?.manifest)).pages.map((page: { purpose: string }) => page.purpose)
  ).toEqual(['封面', '目录']);
  await expect(
    catalog.confirmTemplate(person, confirmed.revisionId, [
      { order: 1, purpose: '封面' },
      { order: 2, purpose: '目录' }
    ])
  ).rejects.toMatchObject({ code: 'invalid_request' });
  const pending = await catalog.save({
    actor: person,
    key: 'draft.via-service',
    name: '经操作确认',
    format: 'pptx',
    kind: 'template',
    bytes: new Uint8Array([4, 5, 6]),
    manifest: JSON.stringify({
      format: 'pptx',
      pages: [{ order: 1, purpose: null }]
    }),
    manifestStatus: 'pending'
  });
  const compute = new ComputeHost();
  const service = new OfficeService({
    store: new InMemoryDocumentStore(),
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const viaService = (await service.invoke(
      person,
      'confirmtemplate',
      JSON.stringify({
        revisionId: pending.revisionId,
        purposes: [{ order: 1, purpose: '封面' }]
      }),
      'confirm-1'
    )) as { templates: { manifestStatus: string; revisionId: string }[] };
    expect(viaService.templates[0]?.manifestStatus).toBe('confirmed');
    expect(viaService.templates[0]?.revisionId).not.toBe(pending.revisionId);
  } finally {
    await compute.dispose();
  }
  await db.close();
});

it('creates a new document from a template and leaves that document after revoke', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const person = actor(newEntityId());
  const saved = await catalog.save({
    actor: person,
    key: 'briefing',
    name: '商务',
    format: 'pptx',
    kind: 'theme',
    bytes: officeThemePackage('briefing'),
    manifestStatus: 'confirmed'
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const created = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '路演', format: 'pptx', template: { templateId: saved.templateId } }),
      'create-1'
    )) as { documentId: string; template: { revisionId: string; digest: string } };
    expect(created.template.digest).toBe(saved.digest);
    expect((await catalog.readUse(person, created.documentId))?.revisionId).toBe(saved.revisionId);
    const shipped = await catalog.save({
      actor: person,
      key: 'builtin.office.theme.plain.pptx',
      name: '极简',
      format: 'pptx',
      kind: 'theme',
      bytes: officeThemePackage('plain'),
      manifestStatus: 'confirmed'
    });
    await expect(
      service.invoke(
        person,
        'revoketemplate',
        JSON.stringify({ revisionId: shipped.revisionId }),
        'revoke-shipped'
      )
    ).rejects.toThrow('随插件提供的模板不能撤销。');
    await service.invoke(
      person,
      'revoketemplate',
      JSON.stringify({ revisionId: saved.revisionId }),
      'revoke-1'
    );
    const listed = (await service.invoke(person, 'listtemplates', '{}', '')) as {
      templates: { templateId: string }[];
    };
    expect(listed.templates.some((item) => item.templateId === saved.templateId)).toBe(false);
    expect(listed.templates.some((item) => item.templateId === shipped.templateId)).toBe(true);
    const opened = await store.readDocument(person, created.documentId, 1);
    expect(opened.content.byteLength).toBeGreaterThan(1000);
    await expect(
      service.invoke(
        person,
        'create',
        JSON.stringify({
          title: '再来',
          format: 'pptx',
          template: { templateId: saved.templateId }
        }),
        'create-2'
      )
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(service.invoke(person, 'listtemplates', '{}', '')).resolves.toBeTruthy();
  } finally {
    await compute.dispose();
  }
});

it('recolors a shipped theme when create names a color variant', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const person = actor(newEntityId());
  const saved = await catalog.save({
    actor: { tenantId: person.tenantId, userId: 'system:office-templates' },
    key: 'builtin.office.theme.briefing.pptx',
    name: '商务汇报',
    format: 'pptx',
    kind: 'theme',
    bytes: officeThemePackage('briefing'),
    manifestStatus: 'confirmed',
    createdBy: 'system:office-templates'
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const listed = (await service.invoke(
      person,
      'listtemplates',
      JSON.stringify({ format: 'pptx' }),
      ''
    )) as {
      templates: Array<{
        key: string;
        variants?: { id: string; name: string }[];
        scenes?: string[];
      }>;
    };
    const row = listed.templates.find((item) => item.key === 'builtin.office.theme.briefing.pptx');
    expect(row?.variants?.map((item) => item.name)).toEqual([
      '商务汇报',
      '简约商务',
      '项目汇报',
      '稳健墨绿'
    ]);
    expect(row?.scenes).toEqual(['周报', '季度回顾', '经营汇报']);
    const created = (await service.invoke(
      person,
      'create',
      JSON.stringify({
        title: '周报',
        format: 'pptx',
        variant: 'business',
        template: { templateId: saved.templateId }
      }),
      'create-variant'
    )) as { documentId: string };
    const opened = await store.readDocument(person, created.documentId, 1);
    expect(Buffer.from(opened.content).toString('utf8')).toContain('396FC5');
    await expect(
      service.invoke(
        person,
        'create',
        JSON.stringify({
          title: '周报',
          format: 'pptx',
          variant: 'missing',
          template: { templateId: saved.templateId }
        }),
        'create-bad-variant'
      )
    ).rejects.toThrow('这份主题没有这个配色。');
    const content = await catalog.save({
      actor: person,
      key: 'weekly.custom',
      name: '周报',
      format: 'pptx',
      kind: 'template',
      bytes: officeThemePackage('briefing'),
      manifestStatus: 'confirmed'
    });
    await expect(
      service.invoke(
        person,
        'create',
        JSON.stringify({
          title: '周报',
          format: 'pptx',
          variant: 'business',
          template: { templateId: content.templateId }
        }),
        'create-content-variant'
      )
    ).rejects.toThrow('配色只用于主题。');
  } finally {
    await compute.dispose();
  }
});

it('names shipped themes in Chinese and saves the current document as a template', async () => {
  const store = new InMemoryDocumentStore();
  const catalog = memoryOfficeTemplateCatalog({ manifestOf: builtinTemplateManifest });
  const person = actor(newEntityId());
  const bytes = officeThemePackage('briefing');
  await catalog.save({
    actor: { tenantId: person.tenantId, userId: 'system:office-templates' },
    key: 'builtin.office.theme.briefing.pptx',
    name: 'briefing',
    format: 'pptx',
    kind: 'theme',
    bytes,
    manifestStatus: 'confirmed',
    createdBy: 'system:office-templates'
  });
  const listed = await catalog.list(person, { kind: 'theme', format: 'pptx' });
  expect(listed.find((item) => item.key === 'builtin.office.theme.briefing.pptx')?.name).toBe(
    '商务汇报'
  );
  const content = await catalog.list(person, { kind: 'template' });
  expect(content).toHaveLength(15);
  expect(new Set(content.map((item) => item.name))).toEqual(
    new Set([
      '材料报送通知',
      '经费使用请示',
      '工作进展情况报告',
      '专项工作进展报告',
      '季度经营复盘',
      '周例会汇报',
      '方案提案',
      '月度经营对比表',
      '经验分享文章',
      '项目立项书',
      '项目实施计划',
      '项目会议纪要',
      '项目进度周报',
      '项目变更申请单',
      '项目验收交接单'
    ])
  );
  expect(
    content.every((item) => item.description && item.palette && item.manifestStatus === 'confirmed')
  ).toBe(true);
  expect((await catalog.list(person, { tag: '会议纪要' })).map((row) => row.name)).toEqual([
    '项目会议纪要'
  ]);
  const weeklyPages = (
    content.find((item) => item.key === 'builtin.office.template.weekly.pptx')?.manifest as {
      pages: { purpose: string }[];
    }
  ).pages;
  expect(weeklyPages.map((page) => page.purpose)).toEqual([
    '封面',
    '目录',
    '本周结论',
    '已完成事项',
    '进展对比',
    '下周分工',
    '待定事项',
    '结束'
  ]);
  const weeklyFile = new Uint8Array(
    readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/templates/weekly.pptx',
        import.meta.url
      )
    )
  );
  const weeklyDeck = openDocument(weeklyFile, {
    sha256: (data) => createHash('sha256').update(data).digest('hex'),
    inflate: (data, method) => {
      if (method !== 8) throw new Error(`method ${method}`);
      return inflateRawSync(data);
    }
  });
  const weeklySlides = inspectDocument(weeklyDeck).slides;
  expect(
    weeklySlides.map((slide) =>
      slide.elements.find((element) => element.name === 'Title')?.text.replaceAll('\n', '')
    )
  ).toEqual([
    '周例会汇报',
    '目录',
    '本周结论',
    '已完成事项',
    '进展对比',
    '下周分工',
    '待定事项',
    '谢谢'
  ]);
  const beforeStyles = inspectDocument(weeklyDeck).styleParts;
  expect(beforeStyles['ppt/theme/theme1.xml']).toMatch(/^[0-9a-f]{64}$/);
  expect(Object.keys(beforeStyles).some((name) => name.startsWith('ppt/slideLayouts/'))).toBe(true);
  const title = weeklySlides[0]?.elements.find((element) => element.name === 'Title');
  if (!title) throw new Error('missing weekly title');
  expect(title.fontSizePt).toBeGreaterThanOrEqual(30);
  expect(title.overflow).toBe(false);
  const testResults = weeklySlides[4]!.elements.find((element) => element.kind === 'chart')!.chart!;
  // The shipped chart holds placeholder figures that every document replaces.
  expect(testResults.series.map(({ values }) => values)).toEqual([
    [4, 2, 2, 1],
    [3, 3, 3, 2]
  ]);
  const done = weeklySlides[3]!.elements
    .filter(({ kind, capability }) => kind === 'shape' && capability === 'editableVerified')
    .map(({ text }) => text);
  expect(done.some((text) => text.includes('[完成情况与结果]'))).toBe(true);
  const edited = openDocument(
    applyCommands(
      weeklyDeck,
      [
        {
          type: 'setTextBody',
          elementId: title.elementId,
          paragraphs: [{ runs: [{ text: '本周结论' }] }]
        }
      ],
      createNodeHost()
    ).output,
    createNodeHost()
  );
  expect(
    inspectDocument(edited).slides[0]?.elements.find((element) => element.name === 'Title')?.text
  ).toBe('本周结论');
  expect(templatePartFailures(beforeStyles, inspectDocument(edited).styleParts)).toEqual([]);
  expect(
    templatePartFailures(beforeStyles, { ...beforeStyles, 'ppt/theme/theme1.xml': 'changed' })
  ).toEqual(['样式部件 ppt/theme/theme1.xml 被改动']);
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const themes = (await service.invoke(
      person,
      'listthemes',
      JSON.stringify({ format: 'pptx' }),
      ''
    )) as {
      templates: Array<{
        key: string;
        scenes?: string[];
        layouts?: string[];
        variants?: { id: string }[];
      }>;
    };
    const briefing = themes.templates.find(
      (item) => item.key === 'builtin.office.theme.briefing.pptx'
    );
    expect(briefing?.variants?.map((item) => item.id)).toEqual([
      'default',
      'business',
      'report',
      'finance'
    ]);
    expect(briefing?.scenes).toEqual(['周报', '季度回顾', '经营汇报']);
    expect(briefing?.layouts).toEqual([...THEME_LAYOUTS]);
    const wordThemes = (await service.invoke(
      person,
      'listthemes',
      JSON.stringify({ format: 'docx' }),
      ''
    )) as { templates: Array<{ key: string; scenes?: string[]; layouts?: string[] }> };
    const wordBriefing = wordThemes.templates.find(
      (item) => item.key === 'builtin.office.theme.briefing.docx'
    );
    expect(wordBriefing?.scenes).toEqual(['周报', '季度回顾', '经营汇报']);
    expect(wordBriefing?.layouts).toBeUndefined();
    const created = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '周报', format: 'pptx' }),
      'create-blank'
    )) as { documentId: string };
    const saved = (await service.invoke(
      person,
      'savetemplate',
      JSON.stringify({
        name: '周报模板',
        format: 'pptx',
        kind: 'template',
        documentId: created.documentId
      }),
      'save-doc'
    )) as { templates: Array<{ name: string; key: string; manifestStatus: string }> };
    expect(saved.templates[0]).toMatchObject({ name: '周报模板', manifestStatus: 'pending' });
    expect(saved.templates[0]?.key.startsWith('saved.')).toBe(true);
  } finally {
    await compute.dispose();
  }
});

it('drafts a pending manifest from the uploaded presentation', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const bytes = deckFromTheme(officeThemePackage('briefing'), '周报');
  const compute = new ComputeHost();
  const service = new OfficeService({
    store: new InMemoryDocumentStore(),
    attachments: {
      read: async () => ({ name: 'briefing.pptx', content: bytes }),
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const saved = (await service.invoke(
      actor(newEntityId()),
      'savetemplate',
      JSON.stringify({
        key: 'weekly',
        name: '周报',
        format: 'pptx',
        kind: 'template',
        attachmentId: 'file-1'
      }),
      'save-1'
    )) as {
      templates: Array<{
        manifestStatus: string;
        manifest: { pages: Array<{ purpose: null; titleElementId: string | null }> };
      }>;
    };
    expect(saved.templates[0]?.manifestStatus).toBe('pending');
    expect(saved.templates[0]?.manifest.pages.length).toBeGreaterThan(0);
    expect(saved.templates[0]?.manifest.pages.every((page) => page.purpose === null)).toBe(true);
    expect(saved.templates[0]?.manifest.pages.some((page) => page.titleElementId)).toBe(true);
  } finally {
    await compute.dispose();
  }
});

it('copies brand colors and fonts into a Word document and leaves the logo off', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const person = actor(newEntityId());
  const saved = await catalog.saveBrand({
    actor: person,
    key: 'keeco-word',
    name: 'KeeCo',
    colors: { accent: '#112233', ink: '#445566' },
    fonts: { majorEa: 'Noto Sans CJK SC' }
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const created = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '周报', format: 'docx', theme: 'briefing' }),
      'brand-word-create'
    )) as { documentId: string; version: number; digest: string };
    const applied = (await service.invoke(
      person,
      'applybrand',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        brandId: saved.brandId
      }),
      'brand-word-apply'
    )) as { version: number; metadata: { logo?: string } };
    expect(applied.version).toBe(created.version + 1);
    expect(applied.metadata.logo).toBeUndefined();
    const opened = await store.readDocument(person, created.documentId, applied.version);
    const entry = parseZip(opened.content).entries.find((item) => item.name === 'word/styles.xml');
    if (!entry) throw new Error('missing styles');
    const styles = new TextDecoder().decode(
      entry.compressionMethod === 0 ? entry.compressedData : inflateRawSync(entry.compressedData)
    );
    expect(styles).toContain('112233');
    expect(styles).toContain('445566');
    expect(styles).toContain('Noto Sans CJK SC');
  } finally {
    await compute.dispose();
  }
});

it('places a brand mark in the Word header and does not duplicate it', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const person = actor(newEntityId());
  const logo = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const saved = await catalog.saveBrand({
    actor: person,
    key: 'keeco-mark',
    name: 'KeeCo',
    colors: { accent: '#112233' },
    logo
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => ({ name: 'logo.png', content: logo }),
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  const partText = (content: Uint8Array, name: string) => {
    const entry = parseZip(content).entries.find((item) => item.name === name);
    if (!entry) throw new Error(`missing ${name}`);
    return new TextDecoder().decode(
      entry.compressionMethod === 0 ? entry.compressedData : inflateRawSync(entry.compressedData)
    );
  };
  try {
    const created = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '周报', format: 'docx', theme: 'briefing' }),
      'brand-mark-create'
    )) as { documentId: string; version: number; digest: string };
    const once = (await service.invoke(
      person,
      'applybrand',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        brandId: saved.brandId
      }),
      'brand-mark-once'
    )) as { version: number; digest: string; metadata: { logo?: string } };
    expect(once.metadata.logo).toBeUndefined();
    const first = await store.readDocument(person, created.documentId, once.version);
    const header = partText(first.content, 'word/header1.xml');
    expect(header.split('name="BrandMark"').length - 1).toBe(2);
    expect(partText(first.content, 'word/header3.xml')).toContain('name="BrandMark"');
    expect(partText(first.content, 'word/_rels/header1.xml.rels')).toContain(
      'media/brand-mark.png'
    );
    expect(
      parseZip(first.content).entries.some((item) => item.name === 'word/media/brand-mark.png')
    ).toBe(true);
    const twice = (await service.invoke(
      person,
      'applybrand',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: once.version,
        baseDigest: once.digest,
        brandId: saved.brandId
      }),
      'brand-mark-twice'
    )) as { version: number };
    const second = await store.readDocument(person, created.documentId, twice.version);
    expect(partText(second.content, 'word/header1.xml').split('name="BrandMark"').length - 1).toBe(
      2
    );
  } finally {
    await compute.dispose();
  }
});

it('places a brand mark on the first Excel sheet and does not duplicate it', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const person = actor(newEntityId());
  const logo = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const saved = await catalog.saveBrand({
    actor: person,
    key: 'keeco-sheet',
    name: 'KeeCo',
    colors: { accent: '#112233' },
    logo
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => ({ name: 'logo.png', content: logo }),
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  const partText = (content: Uint8Array, name: string) => {
    const entry = parseZip(content).entries.find((item) => item.name === name);
    if (!entry) throw new Error(`missing ${name}`);
    return new TextDecoder().decode(
      entry.compressionMethod === 0 ? entry.compressedData : inflateRawSync(entry.compressedData)
    );
  };
  try {
    const created = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '汇总', format: 'xlsx', theme: 'briefing' }),
      'brand-sheet-create'
    )) as { documentId: string; version: number; digest: string };
    const once = (await service.invoke(
      person,
      'applybrand',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        brandId: saved.brandId
      }),
      'brand-sheet-once'
    )) as { version: number; digest: string };
    const first = await store.readDocument(person, created.documentId, once.version);
    expect(
      partText(first.content, 'xl/drawings/drawing1.xml').split('name="BrandMark"').length - 1
    ).toBe(1);
    expect(partText(first.content, 'xl/worksheets/sheet1.xml')).toContain('rIdBrandDrawing');
    expect(partText(first.content, 'xl/drawings/_rels/drawing1.xml.rels')).toContain(
      '../media/brand-mark.png'
    );
    expect(
      parseZip(first.content).entries.some((item) => item.name === 'xl/media/brand-mark.png')
    ).toBe(true);
    const twice = (await service.invoke(
      person,
      'applybrand',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: once.version,
        baseDigest: once.digest,
        brandId: saved.brandId
      }),
      'brand-sheet-twice'
    )) as { version: number };
    const second = await store.readDocument(person, created.documentId, twice.version);
    expect(
      partText(second.content, 'xl/drawings/drawing1.xml').split('name="BrandMark"').length - 1
    ).toBe(1);
  } finally {
    await compute.dispose();
  }
});

it('keeps a personal brand mark after revoke and copies colors into the presentation', async () => {
  const blobs = new MemoryTemplateBlobs();
  const catalog = memoryOfficeTemplateCatalog({ blobs });
  const person = actor(newEntityId());
  const logo = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const saved = await catalog.saveBrand({
    actor: person,
    key: 'keeco',
    name: 'KeeCo',
    colors: { accent: '#112233' },
    fonts: { majorEa: 'Noto Sans CJK SC' },
    logo
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => ({ name: 'logo.png', content: logo }),
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const created = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '发布', format: 'pptx', theme: 'briefing' }),
      'brand-create'
    )) as { documentId: string; version: number; digest: string };
    const applied = (await service.invoke(
      person,
      'applybrand',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        brandId: saved.brandId
      }),
      'brand-apply'
    )) as {
      version: number;
      metadata: { theme?: { accent?: string }; inspect?: { theme?: { accent?: string } } };
    };
    const accent = applied.metadata.theme?.accent ?? applied.metadata.inspect?.theme?.accent;
    expect(accent?.replace(/^#/, '').toLowerCase()).toBe('112233');
    expect(applied.version).toBe(created.version + 1);
    await catalog.revokeBrand(person, saved.brandId);
    await blobs.releaseUnretained();
    expect(
      Buffer.from(await blobs.get(person.tenantId, `blob:${saved.logoDigest!.slice(7)}`)).equals(
        logo
      )
    ).toBe(true);
    const opened = await store.readDocument(person, created.documentId, applied.version);
    expect(opened.content.byteLength).toBeGreaterThan(1000);
    const master = parseZip(opened.content).entries.find(
      (entry) => entry.name === 'ppt/slideMasters/slideMaster1.xml'
    );
    const masterXml = new TextDecoder().decode(
      master && master.compressionMethod === 0
        ? master.compressedData
        : inflateRawSync(master!.compressedData)
    );
    expect(masterXml).toContain('name="BrandMark"');
    await expect(catalog.resolveBrand(person, saved.brandId)).rejects.toMatchObject({
      code: 'not_found'
    });
  } finally {
    await compute.dispose();
  }
});

it('uses the saved default theme and brand when create names neither', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const person = actor(newEntityId());
  const theme = await catalog.save({
    actor: person,
    key: 'briefing',
    name: '商务',
    format: 'pptx',
    kind: 'theme',
    bytes: officeThemePackage('briefing'),
    manifestStatus: 'confirmed'
  });
  const brand = await catalog.saveBrand({
    actor: person,
    key: 'keeco',
    name: 'KeeCo',
    colors: { accent: '#112233' },
    manifestStatus: 'confirmed'
  });
  await catalog.saveDefaults(person, { themeId: theme.templateId, brandId: brand.brandId });
  const compute = new ComputeHost();
  const service = new OfficeService({
    store: new InMemoryDocumentStore(),
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const created = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '发布会', format: 'pptx' }),
      'default-create'
    )) as {
      template: { templateId: string };
      brand: { brandId: string };
      metadata: { theme?: { accent?: string }; inspect?: { theme?: { accent?: string } } };
    };
    expect(created.template.templateId).toBe(theme.templateId);
    expect(created.brand.brandId).toBe(brand.brandId);
    const accent = created.metadata.theme?.accent ?? created.metadata.inspect?.theme?.accent;
    expect(accent?.replace(/^#/, '').toLowerCase()).toBe('112233');
    expect(await service.invoke(person, 'getdefaults', '{}', '')).toMatchObject({
      themeId: theme.templateId,
      brandId: brand.brandId
    });
  } finally {
    await compute.dispose();
  }
});

it('applies a saved Word or Excel theme as a new titled document', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const person = actor(newEntityId());
  const word = await catalog.save({
    actor: person,
    key: 'briefing-docx',
    name: '商务汇报',
    format: 'docx',
    kind: 'theme',
    bytes: readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/themes/briefing.docx',
        import.meta.url
      )
    ),
    manifestStatus: 'confirmed'
  });
  const sheet = await catalog.save({
    actor: person,
    key: 'briefing-xlsx',
    name: '商务汇报',
    format: 'xlsx',
    kind: 'theme',
    bytes: readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/themes/briefing.xlsx',
        import.meta.url
      )
    ),
    manifestStatus: 'confirmed'
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  const partText = (content: Uint8Array, name: string) => {
    const entry = parseZip(content).entries.find((item) => item.name === name);
    if (!entry) throw new Error(`missing ${name}`);
    return new TextDecoder().decode(
      entry.compressionMethod === 0 ? entry.compressedData : inflateRawSync(entry.compressedData)
    );
  };
  try {
    await catalog.saveDefaults(person, { themeId: word.templateId });
    const wordDoc = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '周报', format: 'docx' }),
      'default-word'
    )) as { documentId: string };
    const wordFile = await store.readDocument(person, wordDoc.documentId, 1);
    const document = partText(wordFile.content, 'word/document.xml');
    expect(document).toContain('>周报</w:t>');
    expect(partText(wordFile.content, 'word/styles.xml')).toContain('ListNumber');
    await catalog.saveDefaults(person, { themeId: sheet.templateId });
    const sheetDoc = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '本月', format: 'xlsx' }),
      'default-sheet'
    )) as { documentId: string };
    const sheetFile = await store.readDocument(person, sheetDoc.documentId, 1);
    expect(partText(sheetFile.content, 'xl/worksheets/sheet1.xml')).toContain('本月');
    expect(partText(sheetFile.content, 'xl/styles.xml')).toContain('name="Header"');
  } finally {
    await compute.dispose();
  }
});

it('uses the same theme file for another format when that theme is the default', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const person = actor(newEntityId());
  const deck = await catalog.save({
    actor: person,
    key: 'builtin.office.theme.briefing.pptx',
    name: '商务汇报',
    format: 'pptx',
    kind: 'theme',
    bytes: officeThemePackage('briefing'),
    manifestStatus: 'confirmed'
  });
  await catalog.save({
    actor: person,
    key: 'builtin.office.theme.briefing.docx',
    name: '商务汇报',
    format: 'docx',
    kind: 'theme',
    bytes: readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/themes/briefing.docx',
        import.meta.url
      )
    ),
    manifestStatus: 'confirmed'
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const named = (await service.invoke(
      person,
      'setdefaults',
      JSON.stringify({ themeId: 'briefing', format: 'pptx' }),
      'default-theme-name'
    )) as { themeId: string | null };
    expect(named.themeId).toBe(deck.templateId);
    const created = (await service.invoke(
      person,
      'create',
      JSON.stringify({ title: '周报', format: 'docx' }),
      'default-theme-word'
    )) as { documentId: string };
    const file = await store.readDocument(person, created.documentId, 1);
    const entry = parseZip(file.content).entries.find((item) => item.name === 'word/document.xml');
    if (!entry) throw new Error('missing document');
    const document = new TextDecoder().decode(
      entry.compressionMethod === 0 ? entry.compressedData : inflateRawSync(entry.compressedData)
    );
    expect(document).toContain('>周报</w:t>');
    const styles = parseZip(file.content).entries.find((item) => item.name === 'word/styles.xml');
    if (!styles) throw new Error('missing styles');
    expect(
      new TextDecoder().decode(
        styles.compressionMethod === 0
          ? styles.compressedData
          : inflateRawSync(styles.compressedData)
      )
    ).toContain('ListNumber');
  } finally {
    await compute.dispose();
  }
});

it('recolors a shipped Word or Excel theme when create names a color variant', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const person = actor(newEntityId());
  const owner = { tenantId: person.tenantId, userId: 'system:office-templates' };
  const wordBytes = readFileSync(
    new URL(
      '../../packages/plugins/src/modules/office/kernel/themes/briefing.docx',
      import.meta.url
    )
  );
  const sheetBytes = readFileSync(
    new URL(
      '../../packages/plugins/src/modules/office/kernel/themes/briefing.xlsx',
      import.meta.url
    )
  );
  const word = await catalog.save({
    actor: owner,
    key: 'builtin.office.theme.briefing.docx',
    name: '商务汇报',
    format: 'docx',
    kind: 'theme',
    bytes: wordBytes,
    manifestStatus: 'confirmed',
    createdBy: 'system:office-templates'
  });
  const sheet = await catalog.save({
    actor: owner,
    key: 'builtin.office.theme.briefing.xlsx',
    name: '商务汇报',
    format: 'xlsx',
    kind: 'theme',
    bytes: sheetBytes,
    manifestStatus: 'confirmed',
    createdBy: 'system:office-templates'
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  const partText = (content: Uint8Array, name: string) => {
    const entry = parseZip(content).entries.find((item) => item.name === name);
    if (!entry) throw new Error(`missing ${name}`);
    return new TextDecoder().decode(
      entry.compressionMethod === 0 ? entry.compressedData : inflateRawSync(entry.compressedData)
    );
  };
  try {
    const listed = (await service.invoke(
      person,
      'listtemplates',
      JSON.stringify({ format: 'docx' }),
      ''
    )) as { templates: Array<{ key: string; variants?: { name: string }[] }> };
    expect(
      listed.templates
        .find((item) => item.key === 'builtin.office.theme.briefing.docx')
        ?.variants?.map((item) => item.name)
    ).toEqual(['商务汇报', '简约商务', '项目汇报', '稳健墨绿']);
    const wordDoc = (await service.invoke(
      person,
      'create',
      JSON.stringify({
        title: '周报',
        format: 'docx',
        variant: 'business',
        template: { templateId: word.templateId }
      }),
      'create-word-variant'
    )) as { documentId: string };
    const wordFile = await store.readDocument(person, wordDoc.documentId, 1);
    expect(partText(wordFile.content, 'word/document.xml')).toContain('>周报</w:t>');
    expect(partText(wordFile.content, 'word/styles.xml')).toContain('396FC5');
    expect(partText(wordFile.content, 'word/theme/theme1.xml')).toContain('396FC5');
    expect(partText(wordFile.content, 'word/header1.xml')).toContain('396FC5');
    const kept = (await service.invoke(
      person,
      'create',
      JSON.stringify({
        title: '周报',
        format: 'docx',
        template: { templateId: word.templateId }
      }),
      'create-word-default'
    )) as { documentId: string };
    const keptFile = await store.readDocument(person, kept.documentId, 1);
    expect(partText(keptFile.content, 'word/styles.xml')).toContain('8C3A2F');
    expect(partText(keptFile.content, 'word/styles.xml')).not.toContain('396FC5');
    const sheetDoc = (await service.invoke(
      person,
      'create',
      JSON.stringify({
        title: '本月',
        format: 'xlsx',
        variant: 'business',
        template: { templateId: sheet.templateId }
      }),
      'create-sheet-variant'
    )) as { documentId: string };
    const sheetFile = await store.readDocument(person, sheetDoc.documentId, 1);
    expect(partText(sheetFile.content, 'xl/worksheets/sheet1.xml')).toContain('本月');
    expect(partText(sheetFile.content, 'xl/styles.xml')).toContain('FF396FC5');
    expect(partText(sheetFile.content, 'xl/theme/theme1.xml')).toContain('396FC5');
  } finally {
    await compute.dispose();
  }
});

it('hides an enterprise brand after the member leaves', async () => {
  const personal = newEntityId();
  const enterprise = newEntityId();
  const member = actor(personal);
  const admin = actor(enterprise);
  let linked = true;
  const catalog = memoryOfficeTemplateCatalog({
    visibleTenants: async (current) =>
      current.tenantId === personal && linked ? [personal, enterprise] : [current.tenantId]
  });
  const saved = await catalog.saveBrand({
    actor: admin,
    key: 'corp',
    name: '公司',
    colors: { ink: '#010203' },
    manifestStatus: 'pending'
  });
  await expect(catalog.resolveBrand(member, saved.brandId)).rejects.toMatchObject({
    code: 'permission_denied'
  });
  await catalog.confirmBrand(admin, saved.brandId);
  expect((await catalog.resolveBrand(member, saved.brandId)).kit.colors.ink).toBe('#010203');
  linked = false;
  expect(await catalog.listBrands(member)).toEqual([]);
  await expect(catalog.resolveBrand(member, saved.brandId)).rejects.toMatchObject({
    code: 'not_found'
  });
});

it('does not pretend the template catalog is empty when it is not mounted', async () => {
  const service = new OfficeService({
    store: new InMemoryDocumentStore(),
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: async () => {
      throw new Error('no compute');
    },
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] })
  });
  await expect(service.invoke(actor(newEntityId()), 'listthemes', '{}', '')).rejects.toMatchObject({
    code: 'unavailable',
    message: 'Office 插件未启用'
  });
});

it('duplicates a weekly template page on the same layout', () => {
  const host = createNodeHost();
  const opened = openDocument(
    readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/templates/weekly.pptx',
        import.meta.url
      )
    ),
    host
  );
  const source = opened.model.slides[3];
  if (!source) throw new Error('missing weekly body page');
  expect(source.elements[0]?.text).toBe('已完成事项');
  const layoutOf = (parts: Map<string, Uint8Array>, partName: string) => {
    const rel = parts.get(partName.replace('ppt/slides/', 'ppt/slides/_rels/') + '.rels');
    const xml = rel ? new TextDecoder().decode(rel) : '';
    return xml.match(/slideLayout\d+\.xml/)?.[0] ?? '';
  };
  const sourceLayout = layoutOf(opened.parts, source.partName);
  const before = inspectDocument(opened).styleParts;
  const applied = applyCommands(
    opened,
    [
      {
        type: 'duplicateSlide',
        sourceSlideId: source.slideId,
        afterSlideId: source.slideId,
        clientRef: 'extra'
      }
    ],
    host
  );
  const next = openDocument(applied.output, host);
  const copy = next.model.slides.find((slide) => slide.slideId === applied.allocatedIds['extra']);
  if (!copy) throw new Error('missing duplicated slide');
  expect(copy.elements[0]?.text).toBe('已完成事项');
  expect(layoutOf(next.parts, copy.partName)).toBe(sourceLayout);
  expect(layoutOf(next.parts, source.partName)).toBe(sourceLayout);
  expect(next.model.slides).toHaveLength(9);
  expect(templatePartFailures(before, inspectDocument(next).styleParts)).toEqual([]);
});

it('records the layout of each weekly template page', () => {
  const manifest = JSON.parse(
    builtinTemplateManifest(
      'pptx',
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/templates/weekly.pptx',
          import.meta.url
        )
      )
    )
  ) as {
    pages: Array<{
      layout?: string;
      purpose: null;
      placeholders?: string[];
      titleElementId?: string;
      bodyElementIds?: string[];
      capacity?: Array<{ elementId: string; maxLines: number }>;
    }>;
  };
  expect(manifest.pages.map((page) => page.layout)).toEqual([
    'cover',
    'agenda',
    'bullets',
    'bullets',
    'bullets',
    'bullets',
    'bullets',
    'end'
  ]);
  expect(manifest.pages[0]?.placeholders).toContain('title');
  expect(manifest.pages[2]?.placeholders).toContain('body');
  const cover = manifest.pages[0];
  const bodyPage = manifest.pages[2];
  expect(
    cover?.capacity?.find((item) => item.elementId === cover.titleElementId)?.maxLines
  ).toBeGreaterThan(0);
  expect(
    bodyPage?.capacity?.find((item) => bodyPage.bodyElementIds?.includes(item.elementId))?.maxLines
  ).toBeGreaterThan(0);
  // Every box a document fills reports a capacity, so the overflow guard applies to it.
  for (const name of ['weekly.pptx', 'pitch.pptx', 'special-report.pptx']) {
    const pages = (
      JSON.parse(
        builtinTemplateManifest(
          'pptx',
          readFileSync(
            new URL(
              `../../packages/plugins/src/modules/office/kernel/templates/${name}`,
              import.meta.url
            )
          )
        )
      ) as {
        pages: Array<{
          titleElementId: string | null;
          bodyElementIds: string[];
          capacity: Array<{ elementId: string; maxLines: number }>;
          placeholders: string[];
        }>;
      }
    ).pages;
    for (const page of pages) {
      expect(page.placeholders).toContain('title');
      for (const elementId of [page.titleElementId, ...page.bodyElementIds])
        expect(
          page.capacity.find((item) => item.elementId === elementId)?.maxLines
        ).toBeGreaterThan(0);
    }
  }
  expect(manifest.pages.flatMap((page) => page.placeholders ?? [])).not.toContain('pic');
  expect(manifest.pages.every((page) => page.purpose === null)).toBe(true);
  const pitch = openDocument(
    readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/templates/pitch.pptx',
        import.meta.url
      )
    ),
    createNodeHost()
  );
  const pitchSlides = inspectDocument(pitch).slides;
  expect(
    pitchSlides.map((slide) =>
      slide.elements.find((element) => element.name === 'Title')?.text.replaceAll('\n', '')
    )
  ).toEqual([
    '方案提案',
    '目录',
    '背景与需求',
    '方案对比',
    '费用估算',
    '实施计划',
    '结论与下一步',
    '谢谢'
  ]);
  // Shipped decks carry no sample photography; every figure is a placeholder to replace.
  for (const name of ['weekly.pptx', 'pitch.pptx', 'special-report.pptx'])
    expect(
      inspectDocument(
        openDocument(
          readFileSync(
            new URL(
              `../../packages/plugins/src/modules/office/kernel/templates/${name}`,
              import.meta.url
            )
          ),
          createNodeHost()
        )
      )
        .slides.flatMap((slide) => slide.elements)
        .filter((element) => element.kind === 'picture')
    ).toHaveLength(0);
  const costs = pitchSlides[4]!.elements.find((element) => element.kind === 'chart')!.chart!;
  expect(costs.series.map(({ values }) => values)).toEqual([
    [6, 3, 1],
    [7, 5, 2]
  ]);
});

it('refreshes a shipped builtin when its file or manifest is newer and keeps confirmed purposes', async () => {
  const catalog = memoryOfficeTemplateCatalog({ manifestOf: builtinTemplateManifest });
  const person = actor(newEntityId());
  const owner = { tenantId: person.tenantId, userId: OFFICE_TEMPLATE_ACTOR };
  const weekly = readFileSync(
    new URL(
      '../../packages/plugins/src/modules/office/kernel/templates/weekly.pptx',
      import.meta.url
    )
  );
  const fresh = JSON.parse(builtinTemplateManifest('pptx', weekly)) as {
    pages: Array<{ order: number }>;
  };
  // One purpose per page: carried over only while the shipped page count stays the same.
  const purposes = ['封面', '目录', '本周', '风险', '下周', '待定', '协同', '结束'];
  const stale = await catalog.save({
    actor: owner,
    key: 'builtin.office.template.weekly.pptx',
    name: '周报',
    format: 'pptx',
    kind: 'template',
    bytes: new Uint8Array([1, 2, 3, 4]),
    manifest: JSON.stringify({
      format: 'pptx',
      pages: fresh.pages.map((page, index) => ({ order: page.order, purpose: purposes[index] }))
    }),
    manifestStatus: 'confirmed',
    createdBy: OFFICE_TEMPLATE_ACTOR
  });
  const listed = await catalog.list(person, { kind: 'template' });
  const saved = listed.find((item) => item.key === 'builtin.office.template.weekly.pptx');
  const pages = (
    saved?.manifest as { pages?: Array<{ purpose?: string; placeholders?: string[] }> } | undefined
  )?.pages;
  expect(saved?.revisionId).not.toBe(stale.revisionId);
  expect(saved?.manifestStatus).toBe('confirmed');
  expect(pages?.map((page) => page.purpose)).toEqual(purposes);
  expect(pages?.[0]?.placeholders).toContain('title');
  expect(pages?.[2]?.placeholders).toContain('body');
  const again = await catalog.list(person, { kind: 'template' });
  expect(again.find((item) => item.key === saved?.key)?.revisionId).toBe(saved?.revisionId);
});

it('records Word numbering, cover paragraphs and headers in the template manifest', () => {
  const notice = JSON.parse(
    builtinTemplateManifest(
      'docx',
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/templates/notice.docx',
          import.meta.url
        )
      )
    )
  ) as {
    styles: { styleId: string }[];
    numbering: { numId: string; levels: { level: number; format: string; text: string }[] }[];
    cover?: unknown;
  };
  expect(notice.styles.map((style) => style.styleId)).toEqual(
    expect.arrayContaining([
      'Title',
      'Heading1',
      'Heading2',
      'Heading3',
      'Normal',
      'List1',
      'List4'
    ])
  );
  expect(notice.numbering).toEqual([
    {
      numId: '1',
      levels: [
        { level: 0, format: 'chineseCounting', text: '%1、' },
        { level: 1, format: 'chineseCounting', text: '（%2）' },
        { level: 2, format: 'decimal', text: '%3.' },
        { level: 3, format: 'decimal', text: '（%4）' }
      ]
    }
  ]);
  expect(notice.cover).toBeUndefined();
  const theme = JSON.parse(
    builtinTemplateManifest(
      'docx',
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/themes/briefing.docx',
          import.meta.url
        )
      )
    )
  ) as {
    cover: { style: string; text: string }[];
    headers: { kind: string; type: string; text: string }[];
    tableStyles: { styleId: string }[];
    numbering: { levels: { format: string; text: string }[] }[];
  };
  expect(theme.cover.map((item) => item.style)).toEqual(['Title', 'Subtitle', 'Caption']);
  expect(theme.headers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'header', type: 'default', text: '商务汇报' }),
      expect.objectContaining({ kind: 'header', type: 'even', text: '商务汇报' }),
      expect.objectContaining({ kind: 'header', type: 'first' }),
      expect.objectContaining({ kind: 'footer', type: 'default' }),
      expect.objectContaining({ kind: 'footer', type: 'even' }),
      expect.objectContaining({ kind: 'footer', type: 'first', text: '' })
    ])
  );
  expect(theme.tableStyles.map((style) => style.styleId)).toContain('ThemeTable');
  expect(theme.numbering).toEqual([
    { numId: '1', levels: [{ level: 0, format: 'decimal', text: '%1.' }] }
  ]);
});

it('extracts slide layouts when a presentation is stored as a theme', () => {
  const manifest = JSON.parse(builtinTemplateManifest('pptx', officeThemePackage('briefing'))) as {
    pages: unknown[];
    layouts: Array<{ name: string; placeholders: Array<{ type: string; maxLines: number }> }>;
  };
  expect(manifest.pages).toEqual([]);
  expect(manifest.layouts.map((item) => item.name)).toEqual([...THEME_LAYOUTS]);
  expect(
    manifest.layouts
      .find((item) => item.name === 'cover')
      ?.placeholders.find((item) => item.type === 'title')?.maxLines
  ).toBeGreaterThan(0);
  expect(
    manifest.layouts
      .find((item) => item.name === 'picture')
      ?.placeholders.some((item) => item.type === 'pic')
  ).toBe(true);
});

it('previews the pages of a presentation template without creating a document', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store: new InMemoryDocumentStore(),
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  const person = actor(newEntityId());
  try {
    const saved = await catalog.save({
      actor: person,
      key: 'weekly',
      name: '周报',
      format: 'pptx',
      kind: 'template',
      bytes: deckFromTheme(officeThemePackage('briefing'), '本周工作')
    });
    const preview = (await service.invoke(
      person,
      'previewtemplate',
      JSON.stringify({ template: { templateId: saved.templateId } }),
      ''
    )) as { revisionNumber: number; pages: { order: number; svg: string }[] };
    expect(preview.revisionNumber).toBe(1);
    expect(preview.pages).toHaveLength(1);
    expect(preview.pages[0]?.svg).toContain('本周工作');
    expect(preview.pages[0]?.svg.startsWith('<svg')).toBe(true);
    const theme = await catalog.save({
      actor: { tenantId: person.tenantId, userId: 'system:office-templates' },
      key: 'builtin.office.theme.briefing.pptx',
      name: '商务汇报',
      format: 'pptx',
      kind: 'theme',
      bytes: officeThemePackage('briefing'),
      manifestStatus: 'confirmed',
      createdBy: 'system:office-templates'
    });
    const drawn = (await service.invoke(
      person,
      'previewtemplate',
      JSON.stringify({ template: { templateId: theme.templateId } }),
      'preview-theme'
    )) as { pages: { order: number; layout?: string; svg: string }[] };
    expect(drawn.pages.map((page) => page.layout)).toEqual([...THEME_LAYOUTS]);
    expect(drawn.pages[0]?.svg).toContain('封面');
    const colored = (await service.invoke(
      person,
      'previewtemplate',
      JSON.stringify({
        variant: 'business',
        template: { templateId: theme.templateId }
      }),
      'preview-variant'
    )) as { pages: { svg: string }[] };
    expect(colored.pages[0]?.svg.toLowerCase()).toContain('396fc5');
  } finally {
    await compute.dispose();
  }
});

it('saves an uploaded presentation as a theme with its layouts', async () => {
  const catalog = memoryOfficeTemplateCatalog();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store: new InMemoryDocumentStore(),
    attachments: {
      read: async (_actor, id) => ({
        name: id === 'deck' ? 'deck.pptx' : 'briefing.pptx',
        content:
          id === 'deck'
            ? deckFromTheme(officeThemePackage('briefing'), '季度回顾')
            : officeThemePackage('briefing')
      }),
      publish: async () => {
        throw new Error('no publish');
      }
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    templates: catalog
  });
  try {
    const saved = (await service.invoke(
      actor(newEntityId()),
      'savetemplate',
      JSON.stringify({
        key: 'uploaded-theme',
        name: '上传的主题',
        format: 'pptx',
        kind: 'theme',
        attachmentId: 'file-1'
      }),
      'save-theme'
    )) as {
      templates: Array<{ manifest: { pages: unknown[]; layouts: Array<{ name: string }> } }>;
    };
    expect(saved.templates[0]?.manifest.pages).toEqual([]);
    expect(saved.templates[0]?.manifest.layouts.map((item) => item.name)).toEqual([
      ...THEME_LAYOUTS
    ]);
    const promoted = (await service.invoke(
      actor(newEntityId()),
      'savetemplate',
      JSON.stringify({
        key: 'uploaded-theme-unlabeled',
        name: '未标注的主题',
        format: 'pptx',
        kind: 'template',
        attachmentId: 'file-2'
      }),
      'save-theme-unlabeled'
    )) as { templates: Array<{ kind: string; manifest: { layouts: Array<{ name: string }> } }> };
    expect(promoted.templates[0]?.kind).toBe('theme');
    expect(promoted.templates[0]?.manifest.layouts.map((item) => item.name)).toEqual([
      ...THEME_LAYOUTS
    ]);
    await expect(
      service.invoke(
        actor(newEntityId()),
        'savetemplate',
        JSON.stringify({
          key: 'not-a-theme',
          name: '有内容页',
          format: 'pptx',
          kind: 'theme',
          attachmentId: 'deck'
        }),
        'save-theme-with-slides'
      )
    ).rejects.toThrow('主题不能包含内容页。');
  } finally {
    await compute.dispose();
  }
});

it('ships the summary template input range apart from formula cells', () => {
  const manifest = JSON.parse(
    builtinTemplateManifest(
      'xlsx',
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/templates/summary.xlsx',
          import.meta.url
        )
      )
    )
  ) as {
    definedNames: { name: string; refersTo: string }[];
    sheets: {
      formulaCells: string[];
      inputCells: string[];
      numberFormats: { cell: string; format: string }[];
    }[];
  };
  expect(manifest.definedNames).toEqual([{ name: '输入', refersTo: '月度经营!$B$3:$D$9' }]);
  const inputs = Array.from({ length: 7 }, (_, i) =>
    ['B', 'C', 'D'].map((col) => col + (i + 3))
  ).flat();
  expect(manifest.sheets[0]?.inputCells).toEqual(inputs);
  expect(manifest.sheets[0]?.formulaCells).toEqual([
    'E4',
    'E5',
    'E6',
    'E7',
    'E8',
    'E9',
    'B10',
    'C10',
    'E10',
    'B11',
    'C11',
    'E11',
    'B12',
    'C12',
    'E12'
  ]);
  const theme = JSON.parse(
    builtinTemplateManifest(
      'xlsx',
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/themes/briefing.xlsx',
          import.meta.url
        )
      )
    )
  ) as { styles?: { name: string }[] };
  expect(theme.styles?.map((style) => style.name)).toEqual([
    'Normal',
    'Header',
    'Total',
    '数字',
    '百分比',
    '日期',
    '图表'
  ]);
  expect(theme.styles?.at(-1)).toEqual({ name: '图表', note: '样式 10' });
  expect(manifest.sheets[0]?.numberFormats).toEqual(
    expect.arrayContaining(
      ['B4', 'C4', 'E4', 'B12', 'C12', 'E12'].map((cell) => ({ cell, format: '#,##0.00' }))
    )
  );
});

it('ships four numbering levels in the notice template', () => {
  const notice = new TextDecoder().decode(
    readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/templates/notice.docx',
        import.meta.url
      )
    )
  );
  expect(notice).toContain('numbering.xml');
  expect(notice).toContain('chineseCounting');
  expect(notice).toContain('%1、');
  expect(notice).toContain('w:styleId="List1"');
  expect(notice).toContain('w:styleId="List4"');
  expect(notice).toContain('发文机关');
  expect(notice).toContain('成文日期');
  expect(notice.match(/w:pStyle w:val="List/g)).toHaveLength(3);
});

it('ships the direction of every gradient where Office and the renderer read it', () => {
  const host = createNodeHost();
  // DrawingML keeps the direction on the `a:lin` child of `a:gradFill`. An
  // attribute of that name is ignored, which lays every gradient out sideways.
  const gradientsOf = (xml: string) =>
    (xml.match(/<a:gradFill\b[^>]*>[\s\S]*?<\/a:gradFill>/gu) ?? []).map((fill) => {
      expect(fill).not.toMatch(/^<a:gradFill\b[^>]*\slin=/u);
      const angle = /<a:lin ang="(\d+)"/u.exec(fill);
      expect(angle, 'gradient without a direction').not.toBeNull();
      return Number(angle![1]) / 60000;
    });
  const anglesOf = (items: DisplayItem[]): number[] =>
    items.flatMap((item) => (item.fill?.kind === 'gradient' ? [item.fill.angleDeg ?? 0] : []));
  for (const kind of ['pitch', 'weekly', 'special-report']) {
    const opened = openDocument(
      readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/templates/${kind}.pptx`,
          import.meta.url
        )
      ),
      host
    );
    const written = [...opened.parts]
      .filter(([name]) => name.endsWith('.xml'))
      .flatMap(([, bytes]) => gradientsOf(new TextDecoder().decode(bytes)));
    expect(written.length, kind).toBeGreaterThan(0);
    // Each page reads back the directions its own shapes were written with.
    for (const slide of opened.model.slides) {
      const rendered = anglesOf(buildRenderTree(opened.model, slide.slideId, opened.parts).items);
      for (const angle of gradientsOf(
        new TextDecoder().decode(opened.parts.get(slide.partName)!)
      )) {
        const at = rendered.indexOf(angle);
        expect(at, `${kind} ${slide.partName} gradient at ${angle}°`).toBeGreaterThanOrEqual(0);
        rendered.splice(at, 1);
      }
    }
  }
});

it.each(['pitch', 'weekly', 'special-report'])(
  'keeps letter-spaced labels opaque for Impress export in %s',
  (template) => {
    const opened = openDocument(
      readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/templates/${template}.pptx`,
          import.meta.url
        )
      ),
      createNodeHost()
    );
    let labels = 0;
    for (const [part, bytes] of opened.parts) {
      if (!/^ppt\/(?:slides|slideLayouts)\/[^/]+\.xml$/u.test(part)) continue;
      walkElements(parseXml(bytes), (run) => {
        if (run.localName !== 'rPr' || !(Number(attr(run, 'spc')) > 0)) return;
        labels += 1;
        walkElements(run, (color) => {
          if (color.localName === 'alpha') expect(Number(attr(color, 'val')), part).toBe(100000);
        });
      });
    }
    expect(labels).toBeGreaterThan(0);
  }
);
