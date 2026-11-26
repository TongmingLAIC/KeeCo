import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { builtinTemplateManifest } from '@keeco/office';
import { BUILTIN_CONTENT } from '../../packages/plugins/src/modules/office/builtin-content-templates.js';
import {
  memoryOfficeTemplateCatalog,
  OFFICE_TEMPLATE_ACTOR
} from '../../packages/plugins/src/modules/office/template-catalog.js';

const weeklyTopics = ['封面', '本周结论', '已交付事项', '指标对比', '下周分工', '待定事项'];
const pitchTopics = ['封面', '客户现状', '试点方案', '样本结果', '实施与验收', '待确认条件'];
const reportTopics = [
  '封面',
  '总体情况',
  '工作目标与范围',
  '目标完成情况',
  '重点任务进展',
  '主要做法与成效',
  '问题与风险',
  '下一步安排',
  '需协调与决策事项',
  '数据与材料来源'
];
const cases = [
  {
    filename: 'weekly.pptx',
    name: '周报',
    topics: Array<string | null>(6).fill(null),
    catalogCopy: false
  },
  {
    filename: 'pitch.pptx',
    name: '路演',
    topics: Array<string | null>(6).fill(null),
    catalogCopy: false
  },
  { filename: 'special-report.pptx', name: '专项汇报', topics: reportTopics, catalogCopy: false },
  { filename: 'weekly.pptx', name: '团队周会简报', topics: weeklyTopics, catalogCopy: true },
  { filename: 'pitch.pptx', name: '客户试点提案', topics: pitchTopics, catalogCopy: true },
  {
    filename: 'special-report.pptx',
    name: '专项进展汇报',
    topics: reportTopics.with(5, '验收方法'),
    catalogCopy: true
  },
  { filename: 'special-report.pptx', name: '专项进展汇报', topics: reportTopics, catalogCopy: true }
];

it.each(cases)(
  'upgrades $name with current topics and retains its old revision',
  async ({ filename, name, topics, catalogCopy }) => {
    const catalog = memoryOfficeTemplateCatalog({ manifestOf: builtinTemplateManifest });
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const key = 'builtin.office.template.' + filename;
    const previousManifest = {
      format: 'pptx',
      pages: topics.map((purpose, i) => ({ order: i + 1, purpose })),
      ...(catalogCopy ? { catalog: { name, tags: [name] } } : {})
    };
    const saved = await catalog.save({
      actor,
      key,
      name,
      kind: 'template',
      format: 'pptx',
      bytes: new Uint8Array([1, 2, 3]),
      manifest: JSON.stringify(previousManifest),
      manifestStatus: 'confirmed',
      createdBy: OFFICE_TEMPLATE_ACTOR
    });
    const filter = { kind: 'template', format: 'pptx' };
    const current = (await catalog.list(actor, filter)).find((row) => row.key === key)!;
    const spec = BUILTIN_CONTENT[filename]!;
    expect(current).toMatchObject({
      templateId: saved.templateId,
      name: spec.name,
      tags: expect.arrayContaining([name])
    });
    expect(current.revisionId).not.toBe(saved.revisionId);
    expect(current.manifest).toMatchObject({
      pages: spec.pagePurposes!.map((purpose) => ({ purpose, purposeSource: 'builtin' }))
    });
    expect((await catalog.list(actor, filter)).find((row) => row.key === key)?.revisionId).toBe(
      current.revisionId
    );
    const [pinned] = await catalog.list(
      actor,
      filter,
      new Map([[saved.templateId, saved.revisionId]])
    );
    expect(pinned?.manifest).toEqual(previousManifest);
    expect(
      (await catalog.resolve(actor, { templateId: saved.templateId, revisionId: saved.revisionId }))
        .bytes
    ).toEqual(new Uint8Array([1, 2, 3]));
  }
);

it('carries individual overrides across upgrades and distinguishes explicitly confirmed labels from identical shipped copy', async () => {
  const catalog = memoryOfficeTemplateCatalog({ manifestOf: builtinTemplateManifest });
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const key = 'builtin.office.template.weekly.pptx';
  const shipped = BUILTIN_CONTENT['weekly.pptx']!.pagePurposes!;
  await catalog.save({
    actor,
    key,
    name: '团队周会简报',
    kind: 'template',
    format: 'pptx',
    bytes: new Uint8Array([4]),
    manifestStatus: 'confirmed',
    createdBy: OFFICE_TEMPLATE_ACTOR,
    manifest: JSON.stringify({
      format: 'pptx',
      catalog: { name: '团队周会简报' },
      // Shipped copy is marked as shipped. A person's label either is marked confirmed or,
      // from before sources were recorded, carries no source at all.
      pages: shipped.map((purpose, i) => ({
        order: i + 1,
        purpose: i === 3 ? '客户交付复核' : purpose,
        ...(i === 0 ? { purposeSource: 'confirmed' } : {}),
        ...(i === 1 || i > 3 ? { purposeSource: 'builtin' } : {})
      }))
    })
  });
  const item = (await catalog.list(actor, { kind: 'template' })).find((row) => row.key === key)!;
  const pages = (item.manifest as { pages: { purpose: string; purposeSource: string }[] }).pages;
  expect(pages.map((page) => page.purpose)).toEqual(shipped.with(3, '客户交付复核'));
  expect(pages.map((page) => page.purposeSource)).toEqual([
    'confirmed',
    'builtin',
    'confirmed',
    'confirmed',
    'builtin',
    'builtin',
    'builtin',
    'builtin'
  ]);
});

it('drops stored topics when a shipped deck is redesigned with another page count', async () => {
  // The topics of a six-page deck say nothing about the pages of the eight-page deck that
  // replaced it, even when a person had confirmed them.
  const catalog = memoryOfficeTemplateCatalog({ manifestOf: builtinTemplateManifest });
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const key = 'builtin.office.template.weekly.pptx';
  const saved = await catalog.save({
    actor,
    key,
    name: '团队周会简报',
    kind: 'template',
    format: 'pptx',
    bytes: new Uint8Array([5]),
    manifestStatus: 'confirmed',
    createdBy: OFFICE_TEMPLATE_ACTOR,
    manifest: JSON.stringify({
      format: 'pptx',
      pages: weeklyTopics.map((purpose, i) => ({
        order: i + 1,
        purpose,
        purposeSource: 'confirmed'
      }))
    })
  });
  const pages = (
    (await catalog.list(actor, { kind: 'template' })).find((row) => row.key === key)!.manifest as {
      pages: { purpose: string; purposeSource: string }[];
    }
  ).pages;
  expect(pages.map((page) => page.purpose)).toEqual(BUILTIN_CONTENT['weekly.pptx']!.pagePurposes);
  expect(pages.every((page) => page.purposeSource === 'builtin')).toBe(true);
  // The person's revision is still there for the documents that were created from it.
  expect(
    (await catalog.resolve(actor, { templateId: saved.templateId, revisionId: saved.revisionId }))
      .bytes
  ).toEqual(new Uint8Array([5]));
});
