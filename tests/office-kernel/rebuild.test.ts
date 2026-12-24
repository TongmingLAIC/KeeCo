import { describe, expect, test } from 'vitest';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import { composeDeck } from '../../packages/office-kernel/src/compose.js';
import { type DocumentCommand, OfficeError } from '../../packages/office-kernel/src/protocol.js';
import { parseZip, readPartBytes, zipFromParts } from '../../packages/office-kernel/src/zip.js';
import { attr, elementsByNs, NS, parseXml } from '../../packages/office-kernel/src/xml.js';
import {
  attachTemplateChartWorkbook,
  chartData,
  nativeText,
  notesBody,
  notesPart,
  relsPath,
  resolveTarget,
  tableCell
} from '../../packages/office-kernel/src/package-ops.js';
import { c1Presentation } from './fixtures.js';
import { capture, testHost } from './host.js';
import { createNodeHost } from '../../packages/office-kernel/src/node-host.js';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEUlEQVR4nGJiYGBgAAQAAP//AA8AA/6P688AAAAASUVORK5CYII=';
const pngBytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
// The old tests shipped image bytes inside the command JSON; the production
// policy (review 1.2) only allows owner-authorized asset ids, so the same
// feature assertions run against an approved-asset host.
const assetHost = () => createNodeHost({ approvedAssets: new Map([['approved-image', pngBytes]]) });
const reopen = (parts: Map<string, Uint8Array>) =>
  openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
const text = (parts: Map<string, Uint8Array>, name: string) =>
  new TextDecoder().decode(parts.get(name));
const put = (parts: Map<string, Uint8Array>, name: string, body: string) =>
  parts.set(name, new TextEncoder().encode(body));

describe('rebuild conformance (ported legacy kernel suite)', () => {
  test('unknown commands and extra fields fail closed', () => {
    const source = openDocument(createPresentation('Original'), testHost);
    for (const commands of [
      [{ type: 'invented' }],
      [
        {
          type: 'setNotes',
          slideId: source.model.slides[0]!.slideId,
          text: 'x',
          unsafe: true
        }
      ]
    ]) {
      const error = capture(() => applyCommands(source, commands as DocumentCommand[], testHost));
      expect(error).toBeInstanceOf(OfficeError);
      expect((error as OfficeError).code).toBe('operationInvalid');
    }
  });

  test('paragraphId targets only the second paragraph and sequential edits see updated text', () => {
    const source = openDocument(c1Presentation(), testHost);
    const element = source.model.slides[0]!.elements[0]!;
    const paragraph = element.paragraphs[1]!;
    const commands: DocumentCommand[] = [
      {
        type: 'replaceTextRange',
        elementId: element.elementId,
        paragraphId: paragraph.paragraphId,
        range: { startScalar: 0, endScalar: 3 },
        expectedText: '第二段',
        text: '目标段',
        stylePolicy: 'inheritRangeStart'
      },
      {
        type: 'replaceTextRange',
        elementId: element.elementId,
        paragraphId: paragraph.paragraphId,
        range: { startScalar: 0, endScalar: 3 },
        expectedText: '目标段',
        text: '完成段',
        stylePolicy: 'inheritRangeStart'
      }
    ];
    const result = applyCommands(source, commands, testHost);
    expect(result.model.slides[0]!.elements[0]!.paragraphs[0]!.text).toBe(
      element.paragraphs[0]!.text
    );
    expect(result.model.slides[0]!.elements[0]!.paragraphs[1]!.text).toBe('完成段正文');
    expect(result.certificate.f2).toBe('pass');
  });

  test('Unicode emoji and combining marks cannot be split', () => {
    const source = openDocument(createPresentation('👩‍💻é'), testHost);
    const elementId = source.model.slides[0]!.elements[0]!.elementId;
    const error = capture(() =>
      applyCommands(
        source,
        [
          {
            type: 'replaceTextRange',
            elementId,
            range: { startScalar: 0, endScalar: 1 },
            expectedText: '👩',
            text: 'x',
            stylePolicy: 'inheritRangeStart'
          }
        ],
        testHost
      )
    );
    expect(error).toBeInstanceOf(OfficeError);
    expect((error as OfficeError).code).toBe('textPreconditionFailed');
  });

  test('semantic text replacement finds Unicode and second-paragraph content without offsets', () => {
    const source = openDocument(c1Presentation(), testHost);
    const element = source.model.slides[0]!.elements[0]!;
    const result = applyCommands(
      source,
      [
        {
          type: 'replaceText',
          elementId: element.elementId,
          expectedText: '第二段',
          text: '完成段'
        }
      ],
      testHost
    );
    expect(result.model.slides[0]!.elements[0]!.paragraphs[1]!.text).toBe('完成段正文');
    expect(result.model.slides[0]!.elements[0]!.paragraphs[0]!.text).toBe(
      element.paragraphs[0]!.text
    );
    expect(result.certificate.f1).toBe('pass');
    expect(result.certificate.f2).toBe('pass');
    const unicode = openDocument(createPresentation('😀 待发布 👩‍💻'), testHost);
    const changed = applyCommands(
      unicode,
      [
        {
          type: 'replaceText',
          elementId: unicode.model.slides[0]!.elements[0]!.elementId,
          expectedText: '待发布',
          text: '已发布'
        }
      ],
      testHost
    );
    expect(changed.model.slides[0]!.elements[0]!.text).toBe('😀 已发布 👩‍💻');
  });

  test('semantic replacement rejects ambiguous, absent, split-grapheme and empty originals atomically', () => {
    for (const [original, expectedText, code] of [
      ['已发布，已发布', '已发布', 'textPreconditionFailed'],
      ['aaa', 'aa', 'textPreconditionFailed'],
      ['尚未发布', '已发布', 'textPreconditionFailed'],
      ['👩‍💻', '👩', 'textPreconditionFailed'],
      ['原文', '', 'operationInvalid']
    ] as const) {
      const source = openDocument(createPresentation(original), testHost);
      const element = source.model.slides[0]!.elements[0]!;
      const before = Buffer.from(source.sourceBlob);
      const error = capture(() =>
        applyCommands(
          source,
          [{ type: 'replaceText', elementId: element.elementId, expectedText, text: '新文' }],
          testHost
        )
      );
      expect(error).toBeInstanceOf(OfficeError);
      expect((error as OfficeError).code).toBe(code);
      expect(Buffer.from(source.sourceBlob)).toEqual(before);
      expect(source.model.slides[0]!.elements[0]!.text).toBe(original);
    }
    const source = openDocument(createPresentation('待发布'), testHost);
    const command: DocumentCommand = {
      type: 'replaceText',
      elementId: source.model.slides[0]!.elements[0]!.elementId,
      expectedText: '待发布',
      text: '已发布'
    };
    const error = capture(() => applyCommands(source, [command, command], testHost));
    expect(error).toBeInstanceOf(OfficeError);
    expect((error as OfficeError).code).toBe('textPreconditionFailed');
    expect(source.model.slides[0]!.elements[0]!.text).toBe('待发布'); // a failing batch cannot save its earlier edits
  });

  test('semantic replacement preserves rich run properties and all untouched parts', () => {
    const source = openDocument(c1Presentation(), testHost);
    const element = source.model.slides[0]!.elements[0]!;
    const result = applyCommands(
      source,
      [{ type: 'replaceText', elementId: element.elementId, expectedText: '总结', text: '回顾' }],
      testHost
    );
    const reopened = openDocument(result.output, testHost);
    for (const [part, content] of source.parts) {
      if (part !== element.partName) expect(reopened.parts.get(part)).toEqual(content);
    }
    const styles = (parts: Map<string, Uint8Array>) =>
      text(parts, element.partName).match(
        /<a:(?:rPr|pPr)\b[^>]*(?:\/>|>[\s\S]*?<\/a:(?:rPr|pPr)>)/g
      );
    expect(styles(reopened.parts)).toEqual(styles(source.parts));
    expect(reopened.model.slides[0]!.elements[0]!.paragraphs[0]!.text).toBe('季度回顾');
  });

  test('insertion into an empty native paragraph preserves paragraph properties', () => {
    for (const paragraph of [
      '<a:p/>',
      '<a:p><a:pPr algn="ctr"/><a:endParaRPr sz="2400"/></a:p>',
      '<a:p><a:r><a:t/></a:r></a:p>'
    ]) {
      const initial = openDocument(createPresentation('replace'), testHost);
      const parts = new Map(initial.parts);
      put(
        parts,
        'ppt/slides/slide1.xml',
        text(parts, 'ppt/slides/slide1.xml').replace(/<a:p>.*?<\/a:p>/, paragraph)
      );
      const source = reopen(parts);
      const element = source.model.slides[0]!.elements[0]!;
      const result = applyCommands(
        source,
        [
          {
            type: 'replaceTextRange',
            elementId: element.elementId,
            paragraphId: element.paragraphs[0]!.paragraphId,
            range: { startScalar: 0, endScalar: 0 },
            expectedText: '',
            text: ' 新内容 😀 ',
            stylePolicy: 'inheritRangeStart'
          }
        ],
        testHost
      );
      expect(result.model.slides[0]!.elements[0]!.text).toBe(' 新内容 😀 ');
      if (paragraph.includes('pPr'))
        expect(text(openDocument(result.output, testHost).parts, 'ppt/slides/slide1.xml')).toMatch(
          /algn="ctr"/
        );
    }
  });

  test('fields and line breaks remain readable but are preserve-only', () => {
    const initial = openDocument(createPresentation('replace'), testHost);
    const parts = new Map(initial.parts);
    put(
      parts,
      'ppt/slides/slide1.xml',
      text(parts, 'ppt/slides/slide1.xml').replace(
        /<a:p>.*?<\/a:p>/,
        '<a:p><a:r><a:t>top</a:t></a:r><a:br/><a:fld id="field"><a:t>3</a:t></a:fld></a:p>'
      )
    );
    const source = reopen(parts);
    const element = source.model.slides[0]!.elements[0]!;
    expect(element.text).toBe('top\n3');
    expect(element.capability).toBe('preserveOnly');
    const error = capture(() =>
      applyCommands(
        source,
        [
          {
            type: 'setTextBody',
            elementId: element.elementId,
            paragraphs: [{ runs: [{ text: 'unsafe' }] }]
          }
        ],
        testHost
      )
    );
    expect(String(error)).toMatch(/not editable/);
  });

  test('two images get distinct native IDs and media, with quoted names escaped', () => {
    const host = assetHost();
    const source = openDocument(createPresentation(), testHost);
    const slideId = source.model.slides[0]!.slideId;
    const result = applyCommands(
      source,
      [1, 2].map((index) => ({
        type: 'insertImage',
        slideId,
        clientRef: `image${index}`,
        assetId: 'approved-image',
        name: 'Picture "quoted"'
      })),
      host
    );
    const pictures = result.model.slides[0]!.elements.filter(
      (element) => element.kind === 'picture'
    );
    expect(pictures.length).toBe(2);
    expect(new Set(pictures.map((item) => item.elementId)).size).toBe(2);
    expect(new Set(pictures.map((item) => item.sourceId)).size).toBe(2);
    const opened = openDocument(result.output, testHost);
    expect([...opened.parts.keys()].filter((name) => name.startsWith('ppt/media/')).length).toBe(2);
    const moved = applyCommands(
      opened,
      [
        {
          type: 'setTransform',
          elementId: pictures[1]!.elementId,
          xEmu: 10,
          yEmu: 20,
          cxEmu: 3000,
          cyEmu: 4000
        }
      ],
      host
    );
    expect(moved.certificate.f2).toBe('pass');
  });

  test('native charts insert, render as structured data, update, and remain independent after slide duplication', () => {
    const source = openDocument(createPresentation('图表'), testHost);
    const slideId = source.model.slides[0]!.slideId;
    const inserted = applyCommands(
      source,
      [
        {
          type: 'insertChart',
          slideId,
          clientRef: 'chart',
          chartType: 'column',
          title: '季度趋势',
          categories: ['Q1', 'Q2'],
          series: [{ name: '收入', values: [12, 18] }],
          xEmu: 900000,
          yEmu: 1500000,
          cxEmu: 6400000,
          cyEmu: 3000000
        }
      ],
      testHost
    );
    const withChart = openDocument(inserted.output, testHost);
    expect([...withChart.parts.keys()].some((name) => name.endsWith('.xlsx'))).toBe(false);
    attachTemplateChartWorkbook(
      withChart.parts,
      'ppt/charts/chart1.xml',
      ['Q1', 'Q2'],
      [{ name: '收入', values: [12, 18] }]
    );
    const chartPart = [...withChart.parts].find(([name]) =>
      /^ppt\/charts\/chart\d+\.xml$/.test(name)
    )![1];
    const chartRoot = parseXml(chartPart);
    const names = chartRoot.children
      .filter((node) => node.kind === 'element')
      .map((node) => node.localName);
    expect(names.indexOf('style')).toBeLessThan(names.indexOf('chart'));
    expect(names.indexOf('spPr')).toBeGreaterThan(names.indexOf('chart'));
    expect(new TextDecoder().decode(chartPart)).toContain(
      '<c:spPr><a:solidFill><a:schemeClr val="lt2"/></a:solidFill>'
    );
    expect(new TextDecoder().decode(chartPart)).toContain(
      '<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>'
    );
    const chart = withChart.model.slides[0]!.elements.find(
      (element) => element.elementId === inserted.allocatedIds.chart
    )!;
    expect(chartData(withChart.parts, chart)?.categories).toEqual(['Q1', 'Q2']);
    expect(
      inspectDocument(withChart).slides[0]!.elements.find(
        (element) => element.elementId === chart.elementId
      )?.kind
    ).toBe('chart');

    const duplicated = applyCommands(
      reopen(withChart.parts),
      [
        {
          type: 'duplicateSlide',
          sourceSlideId: slideId,
          clientRef: 'copy',
          afterSlideId: slideId
        }
      ],
      testHost
    );
    const cloned = openDocument(duplicated.output, testHost);
    const cloneSlide = cloned.model.slides.find(
      (slide) => slide.slideId === duplicated.allocatedIds.copy
    )!;
    const cloneChart = cloneSlide.elements.find((element) => chartData(cloned.parts, element))!;
    const edited = openDocument(
      applyCommands(
        cloned,
        [
          {
            type: 'setChartData',
            elementId: cloneChart.elementId,
            chartType: 'line',
            title: '更新后',
            categories: ['Q1', 'Q2'],
            series: [{ name: '收入', values: [20, 28] }]
          }
        ],
        testHost
      ).output,
      testHost
    );
    const originalChart = edited.model.slides[0]!.elements.find((element) =>
      chartData(edited.parts, element)
    )!;
    const editedClone = edited.model.slides[1]!.elements.find((element) =>
      chartData(edited.parts, element)
    )!;
    expect(chartData(edited.parts, originalChart)?.kind).toBe('column');
    expect(chartData(edited.parts, editedClone)?.kind).toBe('line');
    expect(chartData(edited.parts, editedClone)?.series[0]?.values).toEqual([20, 28]);
    const workbookFor = (parts: Map<string, Uint8Array>, chart: string) => {
      const external = elementsByNs(parseXml(parts.get(chart)!), NS.chart, 'externalData')[0]!;
      const id = attr(external, 'id', NS.relationships);
      const rel = elementsByNs(
        parseXml(parts.get(relsPath(chart))!),
        NS.packageRelationships,
        'Relationship'
      ).find((item) => attr(item, 'Id') === id)!;
      expect(attr(rel, 'Type')).toBe(NS.relationships + '/package');
      const name = resolveTarget(chart, attr(rel, 'Target')!);
      const entries = parseZip(parts.get(name)!).entries;
      const book = new Map(entries.map((entry) => [entry.name, readPartBytes(entry, testHost)]));
      return { name, book, sheet: text(book, 'xl/worksheets/sheet1.xml') };
    };
    const sourceBook = workbookFor(edited.parts, 'ppt/charts/chart1.xml');
    const copyBook = workbookFor(edited.parts, 'ppt/charts/chart2.xml');
    expect(copyBook.name).not.toBe(sourceBook.name);
    expect(text(sourceBook.book, 'xl/workbook.xml')).toContain('name="Sheet1"');
    expect(sourceBook.sheet).toContain('<c r="B2"><v>12</v></c>');
    expect(copyBook.sheet).toContain('<c r="B2"><v>20</v></c>');
    expect(copyBook.sheet).toContain('<c r="B3"><v>28</v></c>');
    expect([...edited.parts.keys()].filter((name) => name.endsWith('.xlsx'))).toHaveLength(2);

    const categories = Array.from({ length: 13 }, (_, index) => 'Q' + (index + 1));
    const series = Array.from({ length: 27 }, (_, index) => ({
      name: 'S' + (index + 1),
      values: categories.map((_, row) => index + row)
    }));
    const saveGrid = (input: typeof withChart, grid: typeof series) =>
      openDocument(
        applyCommands(
          input,
          [
            {
              type: 'setChartData',
              elementId: chart.elementId,
              chartType: 'column',
              categories,
              series: grid
            }
          ],
          testHost
        ).output,
        testHost
      );
    const wide = saveGrid(reopen(withChart.parts), series);
    const wideChart = text(wide.parts, 'ppt/charts/chart1.xml');
    expect(wideChart).toContain('Sheet1!$AA$1');
    expect(wideChart).toContain('Sheet1!$AB$2:$AB$14');
    const wideBook = workbookFor(wide.parts, 'ppt/charts/chart1.xml');
    expect(wideBook.sheet).toContain('<c r="AA2"><v>25</v></c>');
    expect(wideBook.sheet).toContain('<c r="AB14"><v>38</v></c>');
    const revisedSeries = series.map((s) => ({ ...s, values: s.values.map((v) => v + 1) }));
    const revised = saveGrid(wide, revisedSeries);
    const revisedBook = workbookFor(revised.parts, 'ppt/charts/chart1.xml');
    expect(revisedBook.name).toBe(wideBook.name);
    expect(revisedBook.sheet).toContain('<c r="AB14"><v>39</v></c>');

    // Someone may have added formulas in PowerPoint after creating the chart.
    // Refuse the edit before changing either the data cache or the linked workbook.
    const customized = new Map(withChart.parts);
    const original = workbookFor(customized, 'ppt/charts/chart1.xml');
    put(
      original.book,
      'xl/worksheets/sheet1.xml',
      original.sheet.replace('<c r="B2"><v>12</v></c>', '<c r="B2"><f>6+6</f><v>12</v></c>')
    );
    const userBook = zipFromParts(Object.fromEntries(original.book));
    customized.set(original.name, userBook);
    const originalChartBytes = customized.get('ppt/charts/chart1.xml');
    const userDocument = reopen(customized);
    const error = capture(() =>
      applyCommands(
        userDocument,
        [
          {
            type: 'setChartData',
            elementId: chart.elementId,
            chartType: 'column',
            categories: ['A & B'],
            series: [{ name: '基准', values: [7] }]
          }
        ],
        testHost
      )
    );
    expect(error).toBeInstanceOf(OfficeError);
    expect(error).toMatchObject({ code: 'unsupportedFeature' });
    expect(userDocument.parts.get('ppt/charts/chart1.xml')).toEqual(originalChartBytes);
    expect(userDocument.parts.get(original.name)).toEqual(userBook);
    const preserved = workbookFor(userDocument.parts, 'ppt/charts/chart1.xml');
    expect(preserved.name).toBe(original.name);
    expect(preserved.sheet).toContain('<f>6+6</f>');
  });

  test('geometry-aware text validation rejects a newly overflowing edit atomically', () => {
    const source = openDocument(createPresentation('容量保护'), testHost);
    const body = source.model.slides[0]!.elements.find((element) => element.name === 'Body 2')!;
    const paragraphs = Array.from({ length: 18 }, (_, index) => ({
      runs: [{ text: `第 ${index + 1} 条需要拆页的长内容` }]
    }));
    const error = capture(() =>
      applyCommands(
        source,
        [{ type: 'setTextBody', elementId: body.elementId, paragraphs }],
        testHost
      )
    );
    expect(error).toBeInstanceOf(OfficeError);
    expect((error as OfficeError).code).toBe('operationInvalid');
    expect((error as OfficeError).message).toMatch(/超出当前文本框/);
    expect((error as OfficeError).message).toContain(body.elementId);
    expect(Number((error as OfficeError).details?.estimatedLines)).toBe(18);
    expect(Number((error as OfficeError).details?.estimatedMaxLines)).toBeLessThan(18);
    expect(Number((error as OfficeError).details?.approximateCJKPerLine)).toBeGreaterThan(0);
    const inspected = inspectDocument(source).slides[0]!.elements.find(
      (element) => element.elementId === body.elementId
    )!;
    expect(inspected.text).toBe('');
    expect(
      source.model.slides[0]!.elements.find((element) => element.elementId === body.elementId)?.text
    ).toBe('');
  });

  test('setTableCell modifies exactly the selected table and replaces all old paragraphs', () => {
    const initial = openDocument(createPresentation(), testHost);
    const parts = new Map(initial.parts);
    const table = (id: number, value: string) =>
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="100"/></a:tblGrid><a:tr h="100"><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${value}</a:t></a:r></a:p><a:p><a:r><a:t>old tail</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    put(
      parts,
      'ppt/slides/slide1.xml',
      text(parts, 'ppt/slides/slide1.xml').replace(
        '</p:spTree>',
        table(4, 'first') + table(5, 'second') + '</p:spTree>'
      )
    );
    const source = reopen(parts);
    const tables = source.model.slides[0]!.elements.filter((item) => item.kind === 'graphicFrame');
    const edited = openDocument(
      applyCommands(
        source,
        [
          {
            type: 'setTableCell',
            elementId: tables[1]!.elementId,
            row: 0,
            column: 0,
            text: 'replaced'
          }
        ],
        testHost
      ).output,
      testHost
    );
    expect(nativeText(tableCell(edited.parts, tables[0]!, 0, 0))).toBe('firstold tail');
    expect(nativeText(tableCell(edited.parts, tables[1]!, 0, 0))).toBe('replaced');
    expect(
      inspectDocument(edited).slides[0]!.elements.find(
        (item) => item.elementId === tables[1]!.elementId
      )!.cells![0]!.text
    ).toBe('replaced');
  });

  test('notes follow existing relationships, retaining unknown adjacent data', () => {
    let source = openDocument(createPresentation(), testHost);
    const slideId = source.model.slides[0]!.slideId;
    source = openDocument(
      applyCommands(source, [{ type: 'setNotes', slideId, text: 'old' }], testHost).output,
      testHost
    );
    const parts = new Map(source.parts);
    for (const [name, bytes] of [...parts]) {
      if (name.includes('notesSlide1')) {
        parts.delete(name);
        parts.set(name.replace('notesSlide1', 'notesSlide99'), bytes);
      }
      if (name.endsWith('.xml') || name.endsWith('.rels')) {
        const nextName = name.replace('notesSlide1', 'notesSlide99');
        put(
          parts,
          nextName,
          new TextDecoder().decode(bytes).replaceAll('notesSlide1', 'notesSlide99')
        );
      }
    }
    put(
      parts,
      'ppt/notesSlides/notesSlide99.xml',
      text(parts, 'ppt/notesSlides/notesSlide99.xml').replace(
        '</p:notes>',
        '<p:extLst><p:ext uri="keep"/></p:extLst></p:notes>'
      )
    );
    const edited = openDocument(
      applyCommands(reopen(parts), [{ type: 'setNotes', slideId, text: 'new notes' }], testHost)
        .output,
      testHost
    );
    expect(notesPart(edited.parts, 'ppt/slides/slide1.xml')).toBe(
      'ppt/notesSlides/notesSlide99.xml'
    );
    expect(nativeText(notesBody(edited.parts, 'ppt/notesSlides/notesSlide99.xml'))).toBe(
      'new notes'
    );
    expect(text(edited.parts, 'ppt/notesSlides/notesSlide99.xml')).toMatch(/uri="keep"/);
    expect(edited.parts.has('ppt/notesSlides/notesSlide1.xml')).toBe(false);
  });

  test('deleting a slide removes its relationship and private notes/media, keeping shared layout', () => {
    const host = assetHost();
    const source = openDocument(createPresentation('keep'), testHost);
    const extra = applyCommands(
      source,
      [
        { type: 'insertSlide', clientRef: 'remove', title: 'remove' },
        { type: 'setNotes', slideId: 'remove', text: 'private notes' },
        {
          type: 'insertImage',
          slideId: 'remove',
          clientRef: 'picture',
          assetId: 'approved-image'
        }
      ],
      host
    );
    const removed = applyCommands(
      openDocument(extra.output, testHost),
      [{ type: 'deleteSlide', slideId: extra.allocatedIds.remove! }],
      testHost
    );
    const opened = openDocument(removed.output, testHost);
    expect(opened.model.slides.length).toBe(1);
    expect(removed.certificate.f1).toBe('pass');
    expect(removed.certificate.f2).toBe('pass');
    expect(opened.parts.has('ppt/slideLayouts/slideLayout1.xml')).toBe(true);
    expect(
      [...opened.parts.keys()].some(
        (name) => name.startsWith('ppt/notesSlides/') || name.startsWith('ppt/media/')
      )
    ).toBe(false);
    const rels = elementsByNs(
      parseXml(opened.parts.get('ppt/_rels/presentation.xml.rels')!),
      NS.packageRelationships,
      'Relationship'
    );
    expect(rels.some((rel) => attr(rel, 'Target')?.includes('slide2.xml'))).toBe(false);
  });

  test('compose stores body bullets, not only titles and notes', () => {
    const source = openDocument(createPresentation('cover'), testHost);
    const result = applyCommands(
      source,
      composeDeck({
        title: 'deck',
        slides: [
          {
            clientRef: 'body',
            title: 'Progress',
            bullets: ['first bullet', '第二条'],
            notes: 'notes'
          }
        ]
      }),
      testHost
    );
    expect(
      inspectDocument(openDocument(result.output, testHost)).slides[1]!.elements.find(
        (item) => item.name === 'Body 2'
      )!.text
    ).toBe('first bullet\n第二条');
  });
});
