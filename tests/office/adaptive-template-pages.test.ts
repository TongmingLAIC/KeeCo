import '../../packages/office/src/node-platform.js';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { InMemoryDocumentStore } from '@keeco/document';
import { newEntityId } from '@keeco/ids';
import { inspectDocument, openDocument, type InspectView } from '@keeco/office-kernel';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { builtinTemplateManifest, OfficeService } from '@keeco/office';
import { memoryOfficeTemplateCatalog } from '../../packages/plugins/src/modules/office/template-catalog.js';
import { runOfficeCompute } from '../../packages/office/src/compute.js';
import { pptxEngine } from '../../packages/office/src/formats-core.js';
import { slotsOf } from '../../packages/office/src/slots.js';

const bytes = readFileSync(
  new URL('../../packages/office-kernel/templates/weekly.pptx', import.meta.url)
);
const host = createNodeHost();
const inspect = (content: Uint8Array) => inspectDocument(openDocument(content, host));
type InspectElement = InspectView['slides'][number]['elements'][number];
const source = inspect(bytes);
const page = source.slides[3]!;
const step = (i: number) => ['1月' + (i + 1) + '日', '节点' + i];
function fill(i: number, slots: unknown, content: Uint8Array = bytes) {
  const slide = source.slides[i]!;
  return pptxEngine.compose(
    content,
    {
      title: '议程',
      designMode: 'preserveTemplate',
      reuseTemplateSlides: true,
      slides: [{ templateSlideId: slide.slideId, title: '议程', clientRef: 'page', slots }]
    },
    host,
    { singleSlide: true }
  ).document;
}

it('respaces a milestone line as items are added and removed, keeping its marks', () => {
  const list = slotsOf(page).find((s) => s.kind === 'list')!;
  expect(list.key).toBe('list:里程碑');
  const marks = (content: Uint8Array) =>
    inspect(content)
      .slides[3]!.elements.filter((e) => e.name.startsWith('装饰 节点'))
      .sort((a, b) => a.xEmu - b.xEmu);
  const three = fill(3, { [list.key]: [step(0), step(1), step(2)] });
  const after = inspect(three);
  expect(marks(three)).toHaveLength(3);
  for (const mark of marks(three)) expect(mark.cxEmu).toBe(mark.cyEmu);
  const [first, second, third] = marks(three) as [InspectElement, InspectElement, InspectElement];
  expect(Math.abs(second.xEmu * 2 - first.xEmu - third.xEmu)).toBeLessThanOrEqual(2);
  for (const i of [0, 1, 2])
    expect(after.slides[3]!.elements.map((e) => e.text)).toContain(step(i).join('\n'));
  expect(after.styleParts).toEqual(source.styleParts);
  expect(
    marks(fill(3, { [list.key]: Array.from({ length: 6 }, (_, i) => step(i)) }, three))
  ).toHaveLength(6);
  expect(marks(fill(3, { [list.key]: null }, three))).toHaveLength(0);
});

it('fills native charts, shrinks oversized text within template type scale and rejects excess content', () => {
  const chart = inspect(
    fill(4, {
      'chart:趋势': { categories: ['甲', '乙'], series: [{ name: '本期', values: [30, 40] }] }
    })
  ).slides[4]!.elements.find((e) => e.name === '趋势');
  expect(chart?.chart?.categories).toEqual(['甲', '乙']);
  const slot = 'text:Body 存在问题';
  const text = '测量'.repeat(60);
  const changed = inspect(fill(3, { [slot]: text })).slides[3]!.elements.find(
    (e) => e.text === text
  )!;
  const initial = page.elements.find((e) => e.elementId === changed.elementId)!;
  expect(changed.fontSizePt!).toBeLessThan(initial.fontSizePt!);
  expect(changed.fontSizePt!).toBeGreaterThanOrEqual(0.75 * initial.fontSizePt!);
  expect(() => fill(3, { [slot]: '测量'.repeat(600) })).toThrow('拆到另一页');
  expect(() => fill(4, { 'text:unknown': 'test' })).toThrow('未知');
});

it('keeps the total row last and in its own style when rows are added', () => {
  const report = readFileSync(
    new URL('../../packages/office-kernel/templates/special-report.pptx', import.meta.url)
  );
  const before = inspect(report).slides[6]!;
  const blank = before.elements.find((e) => e.name === '费用执行')!;
  const rows = Array.from({ length: blank.rowCount! - 1 }, (_, i) => [
    '费用' + i,
    '1',
    '1',
    '1',
    '0',
    ''
  ]);
  const { document } = pptxEngine.compose(
    report,
    {
      title: '费用',
      designMode: 'preserveTemplate',
      reuseTemplateSlides: true,
      slides: [
        {
          templateSlideId: before.slideId,
          title: '费用',
          clientRef: 'page',
          slots: { 'table:费用执行': [...rows, ['合计', '8', '8', '1', '0', '']] }
        }
      ]
    },
    host,
    { singleSlide: true }
  );
  const table = inspect(document).slides[6]!.elements.find((e) => e.name === '费用执行')!;
  const cell = (view: typeof table, row: number) =>
    view.cells!.find((c) => c.row === row && c.column === 0)!;
  expect(table.rowCount).toBe(blank.rowCount! + 1);
  expect(cell(table, table.rowCount! - 1).text).toBe('合计');
  expect(cell(table, table.rowCount! - 1).fillColor).toBe(
    cell(blank, blank.rowCount! - 1).fillColor
  );
  expect(cell(table, table.rowCount! - 2).fillColor).toBe(cell(blank, 1).fillColor);
});

it('exposes the same slots on inspect and manifest and commits added data rows through generatepage', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() },
    store = new InMemoryDocumentStore();
  const templates = memoryOfficeTemplateCatalog({ manifestOf: builtinTemplateManifest });
  const saved = await templates.save({
    actor,
    format: 'pptx',
    kind: 'template',
    key: 'weekly',
    name: '例会',
    bytes,
    manifestStatus: 'confirmed'
  });
  const service = new OfficeService({
    store,
    templates,
    compute: async (job) => {
      const { document, metadata } = await runOfficeCompute(job);
      if (!document) throw new Error('Expected Office compute to return document bytes');
      return { document, metadata };
    },
    installationAuthorizer: { authorize: async () => true },
    attachments: {
      read: async () => {
        throw new Error('unexpected read');
      },
      publish: async () => {
        throw new Error('unexpected publish');
      }
    }
  });
  const invoke = (op: string, args: unknown) =>
    service.invoke(actor, op, JSON.stringify(args), newEntityId());
  const { documentId } = (await invoke('create', {
    format: 'pptx',
    title: '例会',
    template: { templateId: saved.templateId }
  })) as { documentId: string };
  const inspection = (await invoke('inspect', { documentId })) as { metadata: InspectView };
  const planned = inspection.metadata.slides[6]!;
  const key = 'table:下周计划';
  expect(planned).toMatchObject({
    slots: expect.arrayContaining([expect.objectContaining({ key, headerRows: 1, bodyRows: 8 })])
  });
  const manifest = JSON.parse(builtinTemplateManifest('pptx', bytes));
  expect(manifest.pages[6].slots).toEqual((planned as typeof planned & { slots: unknown }).slots);
  const started = (await invoke('startgeneration', {
    documentId,
    outline: {
      title: '例会',
      designMode: 'preserveTemplate',
      pages: [{ title: '下周安排', purpose: '确认交付物', templateSlideId: planned.slideId }]
    }
  })) as { metadata: { generation: { id: string } } };
  const data = Array.from({ length: 9 }, (_, i) => [
    String(i + 1),
    '项目' + i,
    '事项' + i,
    '报告',
    '主办人',
    '周五'
  ]);
  const args = {
    documentId,
    generationId: started.metadata.generation.id,
    pageIndex: 1,
    plan: { slots: { [key]: data } }
  };
  const written = (await invoke('generatepage', args)) as { version: number };
  expect(((await invoke('generatepage', args)) as { version: number }).version).toBe(
    written.version
  );
  const current = inspect((await store.readDocument(actor, documentId, 0)).content);
  const table = current.slides[6]!.elements.find((e) => e.kind === 'table')!;
  expect(table.rowCount).toBe(10);
  expect(table.cells?.filter((c) => c.row === 0).map((c) => c.text)).toEqual([
    '序号',
    '项目或类别',
    '工作内容',
    '交付物',
    '责任人',
    '完成时间'
  ]);
  expect(table.cells?.filter((c) => c.row === 9).map((c) => c.text)).toEqual(data[8]);
  expect(current.styleParts).toEqual(source.styleParts);
});
