import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  applyCommands,
  inspectDocument,
  openDocument,
  parseZip,
  readPartBytes
} from '@keeco/office-kernel';
import { builtinTemplateManifest } from '@keeco/office';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';
import {
  memoryOfficeTemplateCatalog,
  OFFICE_TEMPLATE_ACTOR
} from '../../packages/plugins/src/modules/office/template-catalog.js';

const asset = (name: string) =>
  readFileSync(
    new URL(`../../packages/plugins/src/modules/office/kernel/templates/${name}`, import.meta.url)
  );
const xml = (bytes: Uint8Array, part: string) =>
  new TextDecoder().decode(new OoxmlPackage(bytes).part(part));
const host = {
  sha256: (data: Uint8Array) => createHash('sha256').update(data).digest('hex'),
  inflate: (data: Uint8Array) => inflateRawSync(data)
};

it.each(['notice', 'request', 'report'])(
  'preserves %s page geometry, style and footer parts through native editing',
  (name) => {
    const bytes = asset(`${name}.docx`);
    const body = xml(bytes, 'word/document.xml');
    expect(body).toContain('<w:pgSz w:w="11906" w:h="16838"/>');
    expect(body).toContain('w:top="2098" w:right="1474" w:bottom="1984" w:left="1587"');
    expect(body).toContain('w:linePitch="580"');
    expect(body).toContain('w:tblpYSpec="bottom"');
    expect(body.includes('签发人：')).toBe(name !== 'notice');
    const styles = xml(bytes, 'word/styles.xml');
    expect(styles).toContain('w:eastAsia="仿宋"');
    expect(styles).toContain('w:eastAsia="方正小标宋简体"');
    expect(styles).not.toMatch(/PingFang|YaHei|asciiTheme/);
    expect(xml(bytes, 'word/footer1.xml')).toContain('w:val="right"');
    expect(xml(bytes, 'word/footer2.xml')).toContain('w:val="left"');
    expect(xml(bytes, 'word/footer1.xml')).toContain(' PAGE ');
    expect(xml(bytes, 'word/numbering.xml')).toContain('（%2）');
    const engine = new DocxFormatEngine();
    const blocks = engine.inspect(bytes).metadata['blocks'] as {
      blockId: string;
      style?: string;
      text?: string;
      editable?: boolean;
    }[];
    const title = blocks.find((b) => b.style === 'Title')!;
    expect(title.editable).toBe(true);
    const edited = engine.apply(bytes, [
      { type: 'setTextBody', blockId: title.blockId, text: '关于专项工作有关事项的通知' }
    ]);
    expect(xml(edited.document, 'word/document.xml')).toContain('关于专项工作有关事项的通知');
    for (const part of [
      'word/styles.xml',
      'word/numbering.xml',
      'word/footer1.xml',
      'word/footer2.xml',
      'word/settings.xml'
    ]) {
      expect(xml(edited.document, part)).toBe(xml(bytes, part));
    }
    expect(xml(edited.document, 'word/document.xml')).toContain(
      body.match(/<w:sectPr>[\s\S]*?<\/w:sectPr>/)![0]
    );
  }
);

it('keeps report Word tables editable and section headings intact', () => {
  const bytes = asset('special-report.docx');
  const engine = new DocxFormatEngine();
  const blocks = engine.inspect(bytes).metadata['blocks'] as {
    blockId: string;
    type: string;
    style?: string;
    text?: string;
    editable?: boolean;
  }[];
  const cells = blocks.filter((b) => b.type === 'cell');
  expect(cells.length).toBeGreaterThan(60);
  expect(cells.every((b) => b.editable)).toBe(true);
  // The blank report flows across pages; headings are numbered and no page break is forced.
  expect(
    blocks
      .filter((b) => b.style === 'Heading1')
      .map((b) => b.text)
      .slice(0, 2)
  ).toEqual(['一、总体进展', '二、主要工作及成效']);
  expect(xml(bytes, 'word/document.xml')).not.toContain('<w:pageBreakBefore/>');
  const edited = engine.apply(bytes, [
    { type: 'setTextBody', blockId: cells[0]!.blockId, text: '汇报对象（已核对）' }
  ]);
  expect(xml(edited.document, 'word/document.xml')).toContain('汇报对象（已核对）');
});

it('ships fourteen review slides with editable chart and table data inside the canvas', () => {
  const bytes = asset('special-report.pptx');
  const opened = openDocument(bytes, host);
  expect(opened.model.slides).toHaveLength(14);
  const report = inspectDocument(opened);
  const quarterly = report.slides[4]!.elements.find((element) => element.kind === 'table')!;
  const rates = report.slides[5]!.elements.find((element) => element.kind === 'chart')!.chart!;
  const header = (row: number) =>
    quarterly.cells!.filter((cell) => cell.row === row).map((cell) => cell.text);
  // The shipped table and chart carry prompts, not figures; each document replaces them.
  expect(header(0)).toEqual(['业务板块', '上期收入', '本期收入', '上期毛利', '本期毛利']);
  expect(header(4)).toEqual(['合计', '[金额]', '[金额]', '[金额]', '[金额]']);
  expect(header(1).slice(1)).toEqual(['[金额]', '[金额]', '[金额]', '[金额]']);
  expect(rates.series.map(({ values }) => values)).toEqual([
    [32, 27, 30],
    [28, 30, 24]
  ]);
  const sourceChart = parseZip(bytes).entries.find((e) => e.name === 'ppt/charts/chart1.xml')!;
  expect(new TextDecoder().decode(readPartBytes(sourceChart, host))).toContain('<c:legend>');
  const chartSlide = opened.model.slides[5]!;
  const chart = chartSlide.elements.find((e) => e.kind === 'graphicFrame')!;
  expect(chart).toBeDefined();
  const table = opened.model.slides[4]!.elements.find((e) => e.kind === 'graphicFrame')!;
  expect(table).toBeDefined();
  const next = applyCommands(
    opened,
    [
      {
        type: 'setChartData',
        elementId: chart.elementId,
        chartType: 'column',
        title: '已核对数据',
        categories: ['完成'],
        series: [{ name: '本期', values: [12] }]
      },
      { type: 'setTableCell', elementId: table.elementId, row: 1, column: 0, text: '已核对任务' }
    ],
    host
  );
  const view = JSON.stringify(inspectDocument(openDocument(next.output, host)));
  expect(view).toContain('已核对任务');
  const parts = parseZip(next.output).entries;
  const presentation = new TextDecoder().decode(
    readPartBytes(
      parts.find((e) => e.name === 'ppt/presentation.xml')!,
      host
    )
  );
  expect(presentation).toContain('cx="12192000" cy="6858000"');
  const chartXml = new TextDecoder().decode(
    readPartBytes(
      parts.find((e) => e.name === 'ppt/charts/chart1.xml')!,
      host
    )
  );
  expect(chartXml).toContain('已核对数据');
  expect(chartXml).toContain('12');
  expect(chartXml).toContain('<c:v>12</c:v>');
});

it.each([true, false])(
  'upgrades the legacy notice key and preserves pins (inspector: %s)',
  async (inspect) => {
    const catalog = memoryOfficeTemplateCatalog(
      inspect ? { manifestOf: builtinTemplateManifest } : {}
    );
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const oldBytes = asset('special-report.docx');
    const old = await catalog.save({
      actor,
      createdBy: OFFICE_TEMPLATE_ACTOR,
      key: 'builtin.office.template.notice.docx',
      name: '公文',
      kind: 'template',
      format: 'docx',
      bytes: oldBytes,
      manifestStatus: 'confirmed'
    });
    const listed = await catalog.list(actor, { kind: 'template' });
    const latest = listed.find((t) => t.key === old.key)!;
    expect(latest.name).toBe('材料报送通知');
    const pinned = await catalog.list(actor, {}, new Map([[old.templateId, old.revisionId]]));
    expect(pinned[0]?.name).toBe('公文');
    expect(pinned[0]?.description).toBeUndefined();
    expect(latest.templateId).toBe(old.templateId);
    expect(latest.revisionId).not.toBe(old.revisionId);
    expect(
      (await catalog.resolve(actor, { templateId: old.templateId, revisionId: old.revisionId }))
        .bytes
    ).toEqual(new Uint8Array(oldBytes));
    expect(
      (await catalog.list(actor, { kind: 'template' })).find((t) => t.key === old.key)?.revisionId
    ).toBe(latest.revisionId);
    expect(
      listed
        .filter((t) => ['专项工作进展报告', '季度经营复盘'].includes(t.name))
        .map((t) => t.format)
        .sort()
    ).toEqual(['docx', 'pptx']);
  }
);

it('keeps the notice template’s fixed line spacing in points alongside its font sizes', () => {
  const engine = new DocxFormatEngine();
  const blocks = engine.inspect(asset('notice.docx')).metadata['blocks'] as {
    style: string;
    format: Record<string, unknown>;
  }[];
  for (const [style, fontSizePt, lineSpacingPt] of [
    ['Normal', 16, 29],
    ['Letterhead', 32, 38]
  ] as const) {
    const format = blocks.find((b) => b.style === style)?.format;
    expect(format).toMatchObject({ fontSizePt, lineSpacingRule: 'exact', lineSpacingPt });
    expect(format?.['lineSpacingPercent']).toBe((lineSpacingPt / fontSizePt) * 100);
  }
  expect(JSON.stringify(blocks)).not.toContain('_lineSpacingTwips');
});
