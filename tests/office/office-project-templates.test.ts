import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { InMemoryDocumentStore } from '@keeco/document';
import { ComputeHost, OfficeService, builtinTemplateManifest } from '@keeco/office';
import { firstPartyOfficeAuthorizer } from '@keeco/plugins/documents';
import { memoryOfficeTemplateCatalog } from '../../packages/plugins/src/modules/office/template-catalog.js';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const asset = (name: string) =>
  readFileSync(
    new URL(
      `../../packages/plugins/src/modules/office/kernel/templates/${name}.docx`,
      import.meta.url
    )
  );
const xml = (bytes: Uint8Array, name: string) =>
  new TextDecoder().decode(new OoxmlPackage(bytes).part(name));

type Receipt = {
  documentId: string;
  template?: { templateId: string };
  brand?: { brandId: string };
  metadata: Record<string, unknown>;
};

it('creates a clean article by default, composes into its styles, and respects explicit or saved choices', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const catalog = memoryOfficeTemplateCatalog({ manifestOf: builtinTemplateManifest });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    templates: catalog,
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    attachments: {
      read: async () => {
        throw new Error('no attachment');
      },
      publish: async () => {
        throw new Error('no publication');
      }
    }
  });
  let request = 0;
  const create = async (args: Record<string, unknown>) => {
    const receipt = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'docx', title: '协作中的信息传递', ...args }),
      `article-${++request}`
    )) as Receipt;
    const revision = await store.readDocument(actor, receipt.documentId, 1);
    return { receipt, bytes: revision.content };
  };
  try {
    const listed = await catalog.list(actor, { kind: 'template', format: 'docx' });
    const article = listed.find((row) => row.key === 'builtin.office.template.article.docx');
    expect(article).toBeDefined();
    const blank = await create({});
    expect(blank.receipt.template?.templateId).toBe(article!.templateId);
    const plain = new DocxFormatEngine().inspect(blank.bytes).metadata['blocks'] as {
      text?: string;
    }[];
    expect(plain.filter((block) => block.text?.trim()).map((block) => block.text)).toEqual([
      '协作中的信息传递'
    ]);
    expect(xml(blank.bytes, 'word/styles.xml')).toContain('w:styleId="Quote"');
    expect(xml(blank.bytes, 'word/footer1.xml')).toContain(' PAGE ');
    const composed = await create({
      plan: {
        kind: 'docx',
        title: '协作中的信息传递',
        blocks: [
          { type: 'paragraph', text: '协作中的信息传递' },
          { type: 'paragraph', style: 'Heading1', text: '先约定交付物' },
          { type: 'paragraph', text: '每项交付物应明确接收人和验收依据。' }
        ]
      }
    });
    expect(xml(composed.bytes, 'word/document.xml')).toContain(
      '每项交付物应明确接收人和验收依据。'
    );
    expect(xml(composed.bytes, 'word/styles.xml')).toBe(xml(blank.bytes, 'word/styles.xml'));
    expect(new DocxFormatEngine().inspect(composed.bytes).metadata['blocks']).toMatchObject([
      { style: 'Title', text: '协作中的信息传递', format: { align: 'left', keepNext: true } },
      { style: 'Heading1', format: { keepNext: true, keepLines: true } },
      {
        style: 'Normal',
        format: {
          spaceAfterPt: 6,
          lineSpacingRule: 'atLeast',
          lineSpacingPt: 22,
          widowControl: true
        }
      }
    ]);
    const explicit = await create({ template: { templateId: article!.templateId } });
    expect(xml(explicit.bytes, 'word/document.xml')).toBe(
      xml(asset('article'), 'word/document.xml')
    );
    const theme = (await catalog.list(actor, { kind: 'theme', format: 'docx' })).find(
      (row) => row.key === 'builtin.office.theme.briefing.docx'
    )!;
    await catalog.saveDefaults(actor, { themeId: theme.templateId });
    const saved = await create({});
    expect(saved.receipt.template?.templateId).toBe(theme.templateId);
    const chosen = await create({ theme: 'plain' });
    expect(chosen.receipt.template).toBeUndefined();
    expect(await catalog.readDefaults(actor)).toMatchObject({ themeId: theme.templateId });
    const brand = await catalog.saveBrand({
      actor,
      key: 'article-brand',
      name: '文章品牌',
      logo: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
      ),
      fonts: { majorEa: 'PingFang SC', minorEa: 'Songti SC' },
      manifestStatus: 'confirmed'
    });
    await catalog.saveDefaults(actor, { themeId: null, brandId: brand.brandId });
    const branded = await create({});
    expect(branded.receipt.template?.templateId).toBe(article!.templateId);
    expect(branded.receipt.brand?.brandId).toBe(brand.brandId);
    expect(xml(branded.bytes, 'word/header1.xml')).toContain('name="BrandMark"');
    expect(xml(branded.bytes, 'word/header3.xml')).toContain('name="BrandMark"');
    const brandedBlocks = new DocxFormatEngine().inspect(branded.bytes).metadata['blocks'] as {
      style: string;
      format: { fontEa?: string };
    }[];
    expect(brandedBlocks.find((block) => block.style === 'Normal')?.format.fontEa).toBe(
      'Songti SC'
    );
    expect(brandedBlocks.find((block) => block.style === 'Title')?.format.fontEa).toBe(
      'PingFang SC'
    );
    const explicitlySelected = await create({ template: { templateId: article!.templateId } });
    expect(explicitlySelected.receipt.brand).toBeUndefined();
    expect(xml(explicitlySelected.bytes, 'word/styles.xml')).toBe(
      xml(asset('article'), 'word/styles.xml')
    );
  } finally {
    await compute.dispose();
  }
});

it.each([
  'project-brief',
  'project-plan',
  'project-minutes',
  'project-status',
  'project-change',
  'project-acceptance'
])(
  'publishes %s with native editable coordination tables and preserves its layout on edit',
  async (name) => {
    const catalog = memoryOfficeTemplateCatalog({ manifestOf: builtinTemplateManifest });
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const item = (await catalog.list(actor, { format: 'docx', kind: 'template' })).find(
      (row) => row.key === `builtin.office.template.${name}.docx`
    );
    expect(item).toBeDefined();
    const resolved = await catalog.resolve(actor, { templateId: item!.templateId });
    expect(Buffer.from(resolved.bytes)).toEqual(asset(name));
    const engine = new DocxFormatEngine();
    const blocks = engine.inspect(resolved.bytes).metadata['blocks'] as {
      type: string;
      blockId: string;
      editable?: boolean;
    }[];
    // Forms carry tables; minutes carry numbered paragraphs. Every field stays editable.
    const editable = blocks.filter((block) => block.editable);
    expect(editable.length).toBeGreaterThan(10);
    const cells = editable.filter((block) => block.type === 'cell').length;
    if (name === 'project-minutes') expect(cells).toBe(0);
    else expect(cells).toBeGreaterThan(10);
    const changed = engine.apply(resolved.bytes, [
      { type: 'setTextBody', blockId: editable.at(-1)!.blockId, text: '待负责人复核' }
    ]);
    expect(xml(changed.document, 'word/document.xml')).toContain('待负责人复核');
    expect(xml(changed.document, 'word/styles.xml')).toBe(xml(resolved.bytes, 'word/styles.xml'));
    expect(xml(changed.document, 'word/footer1.xml')).toBe(xml(resolved.bytes, 'word/footer1.xml'));
  }
);
