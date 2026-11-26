import '../../packages/plugins/src/modules/office/service/src/node-platform.js';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { InMemoryDocumentStore } from '@keeco/document';
import { newEntityId } from '@keeco/ids';
import { inspectDocument, openDocument, type InspectView } from '@keeco/office-kernel';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { builtinTemplateManifest, OfficeService } from '@keeco/office';
import { memoryOfficeTemplateCatalog } from '../../packages/plugins/src/modules/office/template-catalog.js';
import { runOfficeCompute } from '../../packages/plugins/src/modules/office/service/src/compute.js';
import { pptxEngine } from '../../packages/plugins/src/modules/office/service/src/formats-core.js';
import { slotsOf } from '../../packages/plugins/src/modules/office/service/src/slots.js';

const bytes = readFileSync(
  new URL('../../packages/plugins/src/modules/office/kernel/templates/weekly.pptx', import.meta.url)
);
const host = createNodeHost();
const inspect = (content: Uint8Array) => inspectDocument(openDocument(content, host));
const source = inspect(bytes);
const page = source.slides[3]!;
const card = (i: number) => ['处理事项 ' + i, '已完成核对', '项目组'];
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

it('resizes an entire numbered card group while keeping the same margins, backgrounds and gap', () => {
  const list = slotsOf(page).find((s) => s.kind === 'list')!;
  expect(list.key).toBe('list:事项');
  const five = fill(3, { [list.key]: Array.from({ length: 5 }, (_, i) => card(i)) });
  const after = inspect(five);
  const frames = after.slides[3]!.elements.filter((e) => e.name.startsWith('装饰')).sort(
    (a, b) => a.xEmu - b.xEmu
  );
  expect(frames).toHaveLength(5);
  expect(frames[0]!.xEmu).toBe(list.items[0]!.frame.xEmu);
  expect(frames[4]!.xEmu + frames[4]!.cxEmu).toBe(
    list.items[2]!.frame.xEmu + list.items[2]!.frame.cxEmu
  );
  const gap = list.items[1]!.frame.xEmu - list.items[0]!.frame.xEmu - list.items[0]!.frame.cxEmu;
  for (const [i, frame] of frames.entries()) {
    if (i)
      expect(
        Math.abs(frame.xEmu - frames[i - 1]!.xEmu - frames[i - 1]!.cxEmu - gap)
      ).toBeLessThanOrEqual(1);
    const inside = after.slides[3]!.elements.filter(
      (e) => e.xEmu >= frame.xEmu && e.xEmu + e.cxEmu <= frame.xEmu + frame.cxEmu
    );
    expect(inside.map((e) => e.text)).toContain(card(i).join('\n'));
    expect(inside.map((e) => e.text)).toContain('0' + (i + 1));
  }
  expect(after.styleParts).toEqual(source.styleParts);
  const smaller = inspect(fill(3, { [list.key]: [card(0), card(1)] }, five)).slides[3]!;
  expect(smaller.elements.filter((e) => e.name.startsWith('装饰'))).toHaveLength(2);
  expect(smaller.elements.map((e) => e.text)).not.toContain('03');
  expect(
    inspect(fill(3, { [list.key]: null }, five)).slides[3]!.elements.map((e) => e.name)
  ).toEqual(['Title']);
});

it('fills native charts, shrinks oversized text within template type scale and rejects excess content', () => {
  const slot = 'text:Body 图表说明';
  const text = '测量'.repeat(30);
  const fitted = inspect(
    fill(4, {
      [slot]: text,
      'chart:Chart 6': { categories: ['甲', '乙'], series: [{ name: '本期', values: [30, 40] }] }
    })
  ).slides[4]!;
  expect(fitted.elements.find((e) => e.kind === 'chart')?.chart?.categories).toEqual(['甲', '乙']);
  const changed = fitted.elements.find((e) => e.text === text)!;
  const initial = source.slides[4]!.elements.find((e) => e.elementId === changed.elementId)!;
  expect(changed.fontSizePt!).toBeLessThan(initial.fontSizePt!);
  expect(changed.fontSizePt!).toBeGreaterThanOrEqual(0.75 * initial.fontSizePt!);
  expect(() => fill(4, { [slot]: '测量'.repeat(600) })).toThrow('拆到另一页');
  expect(() => fill(4, { 'text:unknown': 'test' })).toThrow('未知');
});

it('exposes the same slots on inspect and manifest and commits seven editable data rows through generatepage', async () => {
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
  const planned = inspection.metadata.slides[5]!;
  const key = 'table:下周分工';
  expect(planned).toMatchObject({
    slots: expect.arrayContaining([expect.objectContaining({ key, headerRows: 1, bodyRows: 4 })])
  });
  const manifest = JSON.parse(builtinTemplateManifest('pptx', bytes));
  expect(manifest.pages[5].slots).toEqual((planned as typeof planned & { slots: unknown }).slots);
  const started = (await invoke('startgeneration', {
    documentId,
    outline: {
      title: '例会',
      designMode: 'preserveTemplate',
      pages: [{ title: '下周安排', purpose: '确认交付物', templateSlideId: planned.slideId }]
    }
  })) as { metadata: { generation: { id: string } } };
  const data = Array.from({ length: 7 }, (_, i) => ['事项' + i, '主办人', '周五', '报告']);
  const args = {
    documentId,
    generationId: started.metadata.generation.id,
    pageIndex: 1,
    plan: { slots: { [key]: data, 'text:Body 协同': null } }
  };
  const written = (await invoke('generatepage', args)) as { version: number };
  expect(((await invoke('generatepage', args)) as { version: number }).version).toBe(
    written.version
  );
  const current = inspect((await store.readDocument(actor, documentId, 0)).content);
  const table = current.slides[5]!.elements.find((e) => e.kind === 'table')!;
  expect(table.rowCount).toBe(8);
  expect(table.cells?.filter((c) => c.row === 0).map((c) => c.text)).toEqual([
    '工作项',
    '负责人',
    '完成时间',
    '交付物'
  ]);
  expect(table.cells?.filter((c) => c.row === 7).map((c) => c.text)).toEqual(data[6]);
  expect(current.slides[5]!.elements.map((e) => e.name)).not.toContain('Body 协同');
  expect(current.styleParts).toEqual(source.styleParts);
});
