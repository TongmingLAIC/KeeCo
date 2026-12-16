import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { readFileSync } from 'node:fs';
import {
  applyCommands,
  composeDeck,
  createPresentation,
  DECK_THEMES,
  deckFromTheme,
  themeOverviewDeck,
  displayList,
  OFFICE_THEME_VARIANTS,
  OFFICE_THEMES,
  officeThemePackage,
  openDocument,
  parseXml,
  parseZip,
  readPartBytes,
  OfficeError,
  recolorOfficeTheme,
  readableThemeText,
  recolorStoredPart,
  renderSvg,
  listThemeLayouts,
  THEME_LAYOUTS,
  themeVariantColors,
  walkElements
} from '@keeco/office-kernel';
import { textOccupancy } from '../../packages/plugins/src/modules/office/kernel/src/model.js';
import '../../packages/plugins/src/modules/office/service/src/node-platform.js';
import {
  docxEngine,
  pptxEngine,
  xlsxEngine
} from '../../packages/plugins/src/modules/office/service/src/formats-core.js';
import { draftTemplateManifest } from '../../packages/plugins/src/modules/office/service/src/service.js';
import {
  convertLegacySlide,
  inspectDocument,
  OFFICE_THEME_IDS,
  OFFICE_THEME_TABLE_STYLE,
  presentationWithSlide,
  rearrangeTheme
} from '@keeco/office-kernel';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import {
  paintBrandDocxChrome,
  paintBrandDocxStyles,
  paintBrandFontNames,
  paintBrandXlsxStyles
} from '../../packages/plugins/src/modules/office/kernel/src/theme-variants.js';

const host = createNodeHost();

function titleBox(bytes: Uint8Array) {
  const opened = openDocument(bytes, host);
  const title = opened.model.slides[0]?.elements.find((item) => item.name === 'Title');
  if (!title) throw new Error('missing title');
  return title;
}

describe('office theme packages', () => {
  it('fills a layout placeholder and inherits its box', () => {
    const bytes = presentationWithSlide('briefing', 'bullets', {
      title: '季度回顾',
      bodies: ['收入增长\n成本下降']
    });
    const title = titleBox(bytes);
    expect(title.xEmu).toBe(540000);
    expect(title.yEmu).toBe(280000);
    expect(title.cxEmu).toBe(8000000);
    expect(title.text).toBe('季度回顾');
    expect(title.transformEditable).toBe(false);
    const xml = new TextDecoder().decode(bytes);
    expect(xml).toContain('PingFang SC');
    expect(xml).toContain('script="Hans" typeface="PingFang SC"');
    expect(xml).toContain('+mj-ea');
    expect(xml).not.toContain('微软雅黑');
  });

  it('paints the cover rail in the theme accent', () => {
    const bytes = presentationWithSlide('briefing', 'cover', { title: '封面', bodies: ['一行'] });
    const opened = openDocument(bytes, host);
    const slide = opened.model.slides[0];
    if (!slide) throw new Error('missing slide');
    const svg = renderSvg(displayList(opened.model, slide.slideId, opened.parts));
    expect(svg.toLowerCase()).toContain('#8c3a2f');
  });

  it('keeps a picture mask and crop behind the visible accent plate', () => {
    const geoms = new Set<string>();
    const crops = new Set<string>();
    for (const id of OFFICE_THEME_IDS) {
      const zip = parseZip(officeThemePackage(id));
      const layout = (mark: string): string => {
        const entry = zip.entries.find((item) => {
          if (!/^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(item.name)) return false;
          return new TextDecoder()
            .decode(readPartBytes(item, host))
            .includes(`<p:cSld name="${mark}"`);
        });
        if (!entry) throw new Error(`missing ${mark}`);
        return new TextDecoder().decode(readPartBytes(entry, host));
      };
      const picture = layout('picture');
      expect(picture).toContain('<p:ph type="pic" idx="2"/>');
      expect(picture).toContain('name="Picture"');
      expect(picture).toContain('<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>');
      const slot = picture.slice(picture.indexOf('type="pic"'));
      const geom = slot.match(/prst="([^"]+)"/)?.[1];
      const crop = picture.match(/descr="srcRect:([^"]+)"/)?.[1];
      if (!geom || !crop) throw new Error(`${id} picture layout has no mask`);
      geoms.add(geom);
      crops.add(crop);
      const data = layout('data');
      expect(data).toContain('<p:ph type="chart" idx="2"/>');
      expect(data).toContain('<p:ph type="tbl" idx="3"/>');
      expect(data).toContain('name="Chart"');
      expect(data).toContain('name="Table Placeholder"');
    }
    expect(geoms.size).toBeGreaterThan(3);
    expect(crops.size).toBe(OFFICE_THEME_IDS.length);
  });

  it('fills the picture and chart placeholders when geometry is omitted', () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const assetHost = createNodeHost({ approvedAssets: new Map([['pic', png]]) });
    const picture = openDocument(
      presentationWithSlide('briefing', 'picture', { title: '现场', bodies: ['说明'] }),
      assetHost
    );
    const slideId = picture.model.slides[0]?.slideId;
    if (!slideId) throw new Error('missing slide');
    const filled = applyCommands(
      picture,
      [{ type: 'insertImage', slideId, clientRef: 'photo', assetId: 'pic' }],
      assetHost
    );
    const xml = new TextDecoder().decode(filled.output);
    expect(xml).toContain('prst="roundRect"');
    expect(xml).toContain('<a:srcRect l="8000" t="6000" r="8000" b="6000"/>');
    expect(xml).toContain('<p:ph type="pic" idx="2"/>');
    expect(xml).toContain('x="4800000"');
    const placed = applyCommands(
      openDocument(filled.output, assetHost),
      [
        {
          type: 'insertImage',
          slideId,
          clientRef: 'mark',
          assetId: 'pic',
          xEmu: 100000,
          yEmu: 100000,
          cxEmu: 200000,
          cyEmu: 200000
        }
      ],
      assetHost
    );
    expect(new TextDecoder().decode(placed.output)).toContain('x="100000"');
    const data = openDocument(
      presentationWithSlide('briefing', 'data', { title: '收入', bodies: ['一 | 二'] }),
      assetHost
    );
    const dataId = data.model.slides[0]?.slideId;
    if (!dataId) throw new Error('missing data slide');
    const chart = applyCommands(
      data,
      [
        {
          type: 'insertChart',
          slideId: dataId,
          clientRef: 'bars',
          chartType: 'column',
          categories: ['一', '二'],
          series: [{ name: '收入', values: [1, 2] }]
        }
      ],
      assetHost
    );
    const chartXml = new TextDecoder().decode(chart.output);
    expect(chartXml).toContain('<p:ph type="chart" idx="2"/>');
    expect(chartXml).toContain('x="540000"');
    expect(chartXml).toContain('cy="2800000"');
    const cover = openDocument(deckFromTheme(officeThemePackage('briefing'), '封面'), assetHost);
    const coverId = cover.model.slides[0]?.slideId;
    if (!coverId) throw new Error('missing cover');
    expect(() =>
      applyCommands(
        cover,
        [
          {
            type: 'insertChart',
            slideId: coverId,
            clientRef: 'bars',
            chartType: 'column',
            categories: ['一', '二'],
            series: [{ name: '收入', values: [1, 2] }]
          }
        ],
        assetHost
      )
    ).toThrow(/没有图表占位符/);
    const table = applyCommands(
      data,
      [{ type: 'insertTable', slideId: dataId, clientRef: 'grid', rows: 2, columns: 2 }],
      assetHost
    );
    const tableXml = new TextDecoder().decode(table.output);
    expect(tableXml).toContain('<p:ph type="tbl" idx="3"/>');
    expect(tableXml).toContain('x="540000"');
    expect(tableXml).toContain('cy="2800000"');
    expect(() =>
      applyCommands(
        cover,
        [{ type: 'insertTable', slideId: coverId, clientRef: 'grid', rows: 2, columns: 2 }],
        assetHost
      )
    ).toThrow(/没有表格占位符/);
  });

  it('moves filled picture, chart and table boxes onto the new theme', () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const assetHost = createNodeHost({ approvedAssets: new Map([['pic', png]]) });
    const picture = openDocument(
      presentationWithSlide('briefing', 'picture', { title: '现场', bodies: ['说明'] }),
      assetHost
    );
    const pictureId = picture.model.slides[0]?.slideId;
    if (!pictureId) throw new Error('missing picture slide');
    const filled = applyCommands(
      picture,
      [{ type: 'insertImage', slideId: pictureId, clientRef: 'photo', assetId: 'pic' }],
      assetHost
    );
    const moved = applyCommands(
      openDocument(filled.output, assetHost),
      [{ type: 'rearrangeTheme', theme: 'launch' }],
      assetHost
    );
    const movedDoc = openDocument(moved.output, assetHost);
    const slideXml = new TextDecoder().decode(
      movedDoc.parts.get(movedDoc.model.slides[0]!.partName)!
    );
    expect(slideXml).toContain('现场');
    expect(slideXml).toContain('x="420000"');
    expect(slideXml).toContain('cy="3800000"');
    expect(slideXml).not.toContain('x="4800000"');
    expect(slideXml).toContain('prst="rect"');
    expect(slideXml).toContain('<a:srcRect l="0" t="12000" r="0" b="0"/>');
    expect(moved.allocatedIds['unmatched']).toBeUndefined();
    const data = openDocument(
      presentationWithSlide('briefing', 'data', { title: '收入', bodies: ['一 | 二'] }),
      assetHost
    );
    const dataId = data.model.slides[0]?.slideId;
    if (!dataId) throw new Error('missing data slide');
    const withMedia = applyCommands(
      data,
      [
        {
          type: 'insertChart',
          slideId: dataId,
          clientRef: 'bars',
          chartType: 'column',
          categories: ['一', '二'],
          series: [{ name: '收入', values: [1, 2] }]
        },
        { type: 'insertTable', slideId: dataId, clientRef: 'grid', rows: 2, columns: 2 }
      ],
      assetHost
    );
    const rearranged = applyCommands(
      openDocument(withMedia.output, assetHost),
      [{ type: 'rearrangeTheme', theme: 'launch' }],
      assetHost
    );
    const dataDoc = openDocument(rearranged.output, assetHost);
    const dataXml = new TextDecoder().decode(dataDoc.parts.get(dataDoc.model.slides[0]!.partName)!);
    expect(dataXml).toContain('x="3600000"');
    expect(dataXml).toContain('cy="4600000"');
    expect(dataXml).not.toContain('cy="2800000"');
    expect(rearranged.allocatedIds['unmatched']).toBeUndefined();
    const chart = dataDoc.parts.get('ppt/charts/chart1.xml');
    if (!chart) throw new Error('missing chart');
    const chartXml = new TextDecoder().decode(chart);
    expect(chartXml).toContain('<c:style val="34"/>');
    expect(chartXml).not.toContain('<c:style val="10"/>');
    expect(chartXml).toContain('收入');
  });

  it('moves one slide picture onto the chosen layout and names a picture that stays', () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const assetHost = createNodeHost({ approvedAssets: new Map([['pic', png]]) });
    const picture = openDocument(
      presentationWithSlide('briefing', 'picture', { title: '现场' }),
      assetHost
    );
    const pictureId = picture.model.slides[0]?.slideId;
    const partName = picture.model.slides[0]?.partName;
    if (!pictureId || !partName) throw new Error('missing picture slide');
    const filled = applyCommands(
      picture,
      [{ type: 'insertImage', slideId: pictureId, clientRef: 'photo', assetId: 'pic' }],
      assetHost
    );
    const photoId = filled.allocatedIds['photo'];
    if (!photoId) throw new Error('missing picture');
    const shifted = applyCommands(
      openDocument(filled.output, assetHost),
      [
        {
          type: 'setTransform',
          elementId: photoId,
          xEmu: 100000,
          yEmu: 400000,
          cxEmu: 3900000,
          cyEmu: 4400000
        }
      ],
      assetHost
    );
    const parked = applyCommands(
      openDocument(shifted.output, assetHost),
      [{ type: 'setSlideLayout', slideId: pictureId, layout: 'section' }],
      assetHost
    );
    expect(parked.allocatedIds['unmatched']).toContain('Picture');
    const parkedDoc = openDocument(parked.output, assetHost);
    const parkedXml = new TextDecoder().decode(parkedDoc.parts.get(partName)!);
    expect(parkedXml).toContain('x="100000"');
    expect(parkedXml).toContain('r:embed');
    const restored = applyCommands(
      parkedDoc,
      [{ type: 'setSlideLayout', slideId: pictureId, layout: 'picture' }],
      assetHost
    );
    const restoredXml = new TextDecoder().decode(
      openDocument(restored.output, assetHost).parts.get(partName)!
    );
    expect(restoredXml).toContain('x="4800000"');
    expect(restoredXml).not.toContain('x="100000"');
    expect(restoredXml).toContain('prst="roundRect"');
    expect(restoredXml).toContain('<a:srcRect l="8000" t="6000" r="8000" b="6000"/>');
    expect(restored.allocatedIds['unmatched']).toBeUndefined();
  });

  it('moves one slide chart and table onto the chosen layout and names what stays', () => {
    const opened = openDocument(presentationWithSlide('briefing', 'data', { title: '收入' }), host);
    const slideId = opened.model.slides[0]?.slideId;
    const partName = opened.model.slides[0]?.partName;
    if (!slideId || !partName) throw new Error('missing data slide');
    const filled = applyCommands(
      opened,
      [
        {
          type: 'insertChart',
          slideId,
          clientRef: 'bars',
          chartType: 'column',
          categories: ['一', '二'],
          series: [{ name: '收入', values: [1, 2] }]
        },
        { type: 'insertTable', slideId, clientRef: 'grid', rows: 2, columns: 2 }
      ],
      host
    );
    const chartId = filled.allocatedIds['bars'];
    const tableId = filled.allocatedIds['grid'];
    if (!chartId || !tableId) throw new Error('missing chart or table');
    const shifted = applyCommands(
      openDocument(filled.output, host),
      [
        {
          type: 'setTransform',
          elementId: chartId,
          xEmu: 100000,
          yEmu: 200000,
          cxEmu: 8000000,
          cyEmu: 2800000
        },
        {
          type: 'setTransform',
          elementId: tableId,
          xEmu: 200000,
          yEmu: 300000,
          cxEmu: 8000000,
          cyEmu: 2800000
        }
      ],
      host
    );
    const parked = applyCommands(
      openDocument(shifted.output, host),
      [{ type: 'setSlideLayout', slideId, layout: 'section' }],
      host
    );
    expect(parked.allocatedIds['unmatched']).toContain('Chart');
    expect(parked.allocatedIds['unmatched']).toContain('Table');
    const parkedXml = new TextDecoder().decode(
      openDocument(parked.output, host).parts.get(partName)!
    );
    expect(parkedXml).toContain('x="100000"');
    expect(parkedXml).toContain('x="200000"');
    const restored = applyCommands(
      openDocument(parked.output, host),
      [{ type: 'setSlideLayout', slideId, layout: 'data' }],
      host
    );
    const restoredXml = new TextDecoder().decode(
      openDocument(restored.output, host).parts.get(partName)!
    );
    expect(restoredXml).not.toContain('x="100000"');
    expect(restoredXml).not.toContain('x="200000"');
    expect(restoredXml).toContain('y="1000000"');
    expect(restored.allocatedIds['unmatched']).toBeUndefined();
  });

  it('composes editable evidence and a lead without asking for a theme or slide layout', () => {
    const title = '两地配送试行结果';
    const comparison = '东区节省 1,680 元，西区增加 3,400 元';
    const content = pptxEngine.create(title, '').document;
    const output = pptxEngine.compose(
      content,
      {
        title,
        designMode: 'newTheme',
        replaceExisting: true,
        slides: [
          { clientRef: 'intro', title, bullets: ['同一周内的费用变化'] },
          {
            clientRef: 'cost',
            title: comparison,
            blocks: [
              { heading: '东区', body: '−1,680 元\n短途配送取消中转。' },
              { heading: '西区', body: '+3,400 元\n增加了晚班车。' }
            ]
          },
          {
            clientRef: 'table',
            title: '两地费用变化',
            table: {
              rows: 3,
              columns: 2,
              cells: [
                ['区域', '变化（元）'],
                ['东区', '−1,680'],
                ['西区', '+3,400']
              ]
            }
          },
          {
            clientRef: 'chart',
            title: '东区低于预算 1,680 元，西区高于预算 3,400 元',
            chart: {
              chartType: 'column',
              categories: ['东区', '西区'],
              series: [{ name: '差额', values: [-1680, 3400] }]
            }
          },
          {
            clientRef: 'context',
            title: '费用记录的范围',
            bullets: ['本次仅统计配送费。', '仓储费用另计。']
          },
          { clientRef: 'specified', layout: 'quote', title: '原话', bullets: ['访谈记录'] }
        ]
      },
      host
    );
    const doc = openDocument(output.document, host);
    const slides = inspectDocument(doc).slides;
    expect(slides.map((slide) => slide.layout)).toEqual([
      'cover',
      'comparison',
      'data',
      'data',
      'bullets',
      'quote'
    ]);
    expect(slides.flatMap((slide) => slide.elements).some((element) => element.overflow)).toBe(
      false
    );
    expect(slides[0]!.elements[0]!.fontSizePt).toBeGreaterThan(slides[1]!.elements[0]!.fontSizePt!);
    const sizes = (slide: number) =>
      doc.model.slides[slide]!.elements[1]!.paragraphs.map(
        (paragraph) => paragraph.runs[0]!.fontSizePt!
      );
    expect(sizes(1)[1]).toBeGreaterThan(sizes(1)[0]!);
    expect(sizes(4)[0]).toBeGreaterThan(sizes(4)[1]!);
    const table = displayList(doc.model, slides[2]!.slideId, doc.parts).items.find(
      (item) => item.table
    )?.table;
    expect(table?.rows[1]?.cells[1]?.paragraphs[0]?.align).toBe('right');
    expect(slides[3]!.elements.some((element) => element.kind === 'chart')).toBe(true);
    const chartXml = new TextDecoder().decode(doc.parts.get('ppt/charts/chart1.xml'));
    expect(chartXml).toContain('<c:tickLblPos val="low"/>');
  });

  it('fills chart and table placeholders from a composed data page', () => {
    const opened = openDocument(deckFromTheme(officeThemePackage('briefing'), '封面'), host);
    const cover = opened.model.slides[0]?.slideId;
    if (!cover) throw new Error('missing cover');
    const commands = composeDeck(
      {
        title: '收入',
        theme: 'briefing',
        designMode: 'newTheme',
        slides: [
          {
            title: '收入',
            clientRef: 'data',
            layout: 'data',
            bullets: ['一 | 二'],
            chart: {
              chartType: 'column',
              categories: ['一', '二'],
              series: [{ name: '收入', values: [1, 2] }]
            },
            table: {
              rows: 2,
              columns: 2,
              cells: [
                ['证据', '观察'],
                ['工单', '缺照片']
              ]
            }
          }
        ]
      },
      cover,
      [cover]
    );
    const result = applyCommands(opened, commands, host);
    const next = openDocument(result.output, host);
    const xml = new TextDecoder().decode(next.parts.get(next.model.slides[1]!.partName)!);
    expect(xml).toContain('收入');
    for (const value of ['证据', '观察', '工单', '缺照片']) expect(xml).toContain(value);
    const preview = displayList(next.model, next.model.slides[1]!.slideId, next.parts);
    const table = preview.items.find((item) => item.table)?.table;
    expect(table?.rows[0]?.cells[0]?.fill).toBe('#8c3a2f');
    expect(table?.rows[0]?.cells[0]?.paragraphs[0]?.runs[0]?.color).toBe('#ffffff');
    expect(table?.rows[1]?.cells[0]?.fill).toBe('#f7e9e7');
    expect(xml).toContain('<p:ph type="chart" idx="2"/>');
    expect(xml).toContain('<p:ph type="tbl" idx="3"/>');
    expect(xml).toContain('x="540000"');
    expect(xml).toContain('cy="2800000"');
  });

  it.each([
    ['steps', 3],
    ['case-study', 2],
    ['columns', 2],
    ['comparison', 2],
    ['decision', 3],
    ['branch', 3],
    ['architecture', 3],
    ['pipeline', 3],
    ['cycle', 3]
  ] as const)(
    'keeps each %s heading and explanation together in an editable layout placeholder',
    (layout, count) => {
      const source = openDocument(deckFromTheme(officeThemePackage('briefing'), '封面'), host);
      const blocks = [
        { heading: '材料', body: '工单附有订单号。' },
        { heading: '核对', body: '助手提示缺少照片。' },
        { heading: '确认', body: '经办人决定是否退款。' }
      ].slice(0, count);
      const page = {
        title: '两条处理路径：缺凭证补件、凭证齐全交人工',
        clientRef: 'case',
        layout,
        blocks
      };
      const plan = {
        title: '验收',
        theme: 'briefing',
        designMode: 'newTheme',
        slides: [page]
      } as const;
      const generate = (pages: (typeof page)[]) => composeDeck({ ...plan, slides: pages });
      const result = applyCommands(source, generate([page]), host);
      const reopened = openDocument(result.output, host);
      expect(reopened.model.slides).toHaveLength(2);
      const slide = reopened.model.slides[1]!;
      const svg = renderSvg(displayList(reopened.model, slide.slideId, reopened.parts));
      const xml = new TextDecoder().decode(reopened.parts.get(slide.partName)!);
      const positions = new Set<string>();
      for (const { heading, body } of blocks) {
        const element = slide.elements.find(
          (item) => item.text.includes(heading) && item.text.includes(body)
        );
        expect(element).toBeDefined();
        positions.add(`${element!.xEmu}/${element!.yEmu}`);
        expect(svg).toContain(heading);
        expect(xml).toContain(body);
      }
      expect(positions.size).toBe(count);
      if (layout === 'architecture' || layout === 'pipeline' || layout === 'cycle') {
        expect(xml.match(/<a:custGeom>/g)!.length).toBeGreaterThanOrEqual(6);
        expect(svg).toContain('<path');
        expect(xml).not.toContain('<p:pic>');
      }
      if (layout === 'branch') {
        expect(xml.match(/<p:cxnSp>/g)).toHaveLength(2);
        expect(xml).toContain('<a:stCxn id="3" idx="3"/><a:endCxn id="4" idx="1"/>');
        expect(xml).toContain('<a:endCxn id="5" idx="1"/>');
        expect(
          slide.elements
            .filter((item) => item.name.startsWith('Body'))
            .every((item) => item.transformEditable)
        ).toBe(true);
      }
      expect(xml.match(/<a:rPr[^>]* b="1"/g)).toHaveLength(1 + count);
      expect(() => generate([{ ...page, blocks: blocks.slice(1) }])).toThrow(/labeled blocks/);
    }
  );

  it('fills the picture placeholder from a composed picture page', () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const assetHost = createNodeHost({ approvedAssets: new Map([['pic', png]]) });
    const opened = openDocument(deckFromTheme(officeThemePackage('briefing'), '封面'), assetHost);
    const cover = opened.model.slides[0]?.slideId;
    if (!cover) throw new Error('missing cover');
    const plan = {
      title: '现场',
      theme: 'briefing' as const,
      designMode: 'newTheme' as const,
      slides: [
        {
          title: '现场',
          clientRef: 'shot',
          layout: 'picture' as const,
          image: { assetId: 'pic' }
        }
      ]
    };
    const filled = applyCommands(opened, composeDeck(plan, cover, [cover]), assetHost);
    const next = openDocument(filled.output, assetHost);
    const xml = new TextDecoder().decode(next.parts.get(next.model.slides[1]!.partName)!);
    expect(xml).toContain('现场');
    expect(xml).toContain('<p:ph type="pic" idx="2"/>');
    expect(xml).toContain('prst="roundRect"');
    expect(xml).toContain('<a:srcRect l="8000" t="6000" r="8000" b="6000"/>');
    expect(xml).toContain('x="4800000"');
    expect(() =>
      applyCommands(
        opened,
        composeDeck(
          {
            ...plan,
            slides: [{ ...plan.slides[0]!, clientRef: 'cover-shot', layout: 'cover' }]
          },
          cover,
          [cover]
        ),
        assetHost
      )
    ).toThrow(/没有图片占位符/);
  });

  it('places an authorized image and native data in separate exhibit placeholders', () => {
    const pixels = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const assetHost = createNodeHost({ approvedAssets: new Map([['pic', pixels]]) });
    const source = openDocument(deckFromTheme(officeThemePackage('briefing'), '原稿'), assetHost);
    const page = {
      clientRef: 'review',
      layout: 'exhibit' as const,
      title: '现场及记录',
      bullets: ['对照同期观察。'],
      image: { assetId: 'pic' }
    };
    for (const data of [
      {
        chart: {
          chartType: 'bar' as const,
          categories: ['项目'],
          series: [{ name: '次数', values: [3] }]
        }
      },
      { table: { rows: 2, columns: 1, cells: [['项目'], ['观察记录']] } }
    ]) {
      const { output } = applyCommands(
        source,
        composeDeck({
          title: '记录',
          designMode: 'newTheme',
          theme: 'briefing',
          slides: [{ ...page, ...data }]
        }),
        assetHost
      );
      const next = openDocument(output, assetHost);
      const elements = inspectDocument(next).slides.at(-1)!.elements;
      const img = elements.find((element) => element.kind === 'picture')!;
      const evidence = elements.find(
        (element) => element.kind === 'chart' || element.kind === 'table'
      )!;
      expect(img.xEmu + img.cxEmu).toBeLessThan(evidence.xEmu);
      expect(elements.some((element) => element.text.includes('同期观察'))).toBe(true);
    }
  });
  it.each(['bar', 'column'] as const)(
    'plots negative %s values across zero and preserves numeric labels after export',
    (kind) => {
      const source = openDocument(
        presentationWithSlide('briefing', 'data', { title: '变化' }),
        host
      );
      const result = applyCommands(
        source,
        [
          {
            type: 'insertChart',
            slideId: source.model.slides[0]!.slideId,
            clientRef: 'sample-chart',
            chartType: kind,
            categories: ['甲', '乙', '丙'],
            series: [{ name: '分钟', values: [-4, 2, 0] }]
          }
        ],
        host
      );
      const reopened = openDocument(result.output, host);
      const list = displayList(reopened.model, reopened.model.slides[0]!.slideId, reopened.parts);
      expect(new TextDecoder().decode(reopened.parts.get('ppt/charts/chart1.xml'))).toContain(
        '<c:invertIfNegative val="0"/>'
      );
      const chart = list.items.find((item) => item.chartView)!;
      expect(chart.chartView?.showValues).toBe(true);
      const svg = renderSvg({ ...list, items: [chart] });
      const rectangles = [
        ...svg.matchAll(
          /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" fill="[^"]+"\/>/g
        )
      ].map((match) => match.slice(1).map(Number));
      const [negative, positive, zero] = rectangles.slice(-3);
      const size = kind === 'bar' ? 2 : 3;
      expect(negative![size]).toBeCloseTo(positive![size]! * 2, 1);
      expect(negative![size]).toBeGreaterThan(0);
      expect(zero![size]).toBe(0);
      if (kind === 'bar') expect(positive![0]).toBeCloseTo(negative![0]! + negative![2]!, 1);
      else expect(negative![1]).toBeCloseTo(positive![1]! + positive![3]!, 1);
      for (const value of [-4, 2, 0]) expect(svg).toContain('>' + value + '</text>');
    }
  );

  it('places the real title beside the evidence and resolves native series colors from this deck', () => {
    const source = openDocument(deckFromTheme(officeThemePackage('briefing'), '封面'), host);
    const next = openDocument(
      applyCommands(
        source,
        composeDeck({
          title: '事实',
          theme: 'briefing',
          designMode: 'newTheme',
          slides: [
            {
              title: '先补照片\n再审核',
              clientRef: 'page',
              layout: 'canvas',
              headline: { x: 6, y: 36, w: 30, h: 33, size: 30 },
              chart: {
                chartType: 'bar',
                highlightCategory: '客服',
                categories: ['办公', '客服'],
                series: [{ name: '目标', values: [50, 40] }],
                frame: { x: 45, y: 24, w: 50, h: 60 }
              }
            }
          ]
        }),
        host
      ).output,
      host
    );
    const slide = next.model.slides[1]!;
    const title = slide.elements.find((el) => el.name === 'Title')!;
    expect(title.xEmu).toBe(Math.round(next.model.pageWidthEmu * 0.06));
    expect(title.text).toBe('先补照片\n再审核');
    const view = displayList(next.model, slide.slideId, next.parts);
    const chart = view.items.find((item) => item.chartView)!.chartView!;
    expect(chart.series[0]!.color).not.toBe('#8c3a2f');
    expect(chart.pointColors?.[1]).toBe('#8c3a2f');
    expect(chart.highlightCategory).toBe('客服');
    expect(chart.background).toBe('#f7f4ef');
    expect(chart.ink).toBe('#1c2834');
    expect(chart.showLegend).toBe(false);
  });

  it('positions native chart and table against the actual canvas size and draws callouts above them', () => {
    const page = {
      title: '凭证',
      clientRef: 'folio',
      layout: 'canvas' as const,
      chart: {
        chartType: 'column' as const,
        categories: ['甲', '乙'],
        series: [{ name: '数量', values: [8, 5] }],
        frame: { x: 3, y: 28, w: 46, h: 62 }
      },
      table: {
        rows: 2,
        columns: 1,
        cells: [['凭证'], ['照片']],
        frame: { x: 60, y: 30, w: 30, h: 40 }
      },
      drawing: [
        {
          kind: 'text' as const,
          name: '注释',
          text: '教学示例',
          x: 60,
          y: 75,
          w: 30,
          h: 14,
          size: 14
        }
      ]
    };
    const plan = {
      title: '审查',
      theme: 'briefing' as const,
      designMode: 'newTheme' as const,
      slides: [page]
    };
    const opened = openDocument(deckFromTheme(officeThemePackage('briefing'), '封面'), host);
    const commands = composeDeck(plan, undefined, [], opened.model);
    const next = openDocument(applyCommands(opened, commands, host).output, host);
    const slide = next.model.slides[1]!;
    const chart = slide.elements.find((e) => e.name.startsWith('Chart'))!;
    expect(chart.xEmu).toBe(Math.round(opened.model.pageWidthEmu * 0.03));
    expect(slide.elements.at(-1)!.text).toBe('教学示例');
    expect(
      composeDeck(plan, undefined, [], { pageWidthEmu: 1000000, pageHeightEmu: 800000 }).find(
        (c) => c.type === 'insertChart'
      )
    ).toMatchObject({ xEmu: 30000, yEmu: 224000, cxEmu: 460000, cyEmu: 496000 });
    expect(() => composeDeck({ ...plan, slides: [{ ...page, layout: 'data' }] })).toThrow('canvas');
    expect(() =>
      composeDeck({
        ...plan,
        slides: [{ ...page, image: { assetId: 'abc', frame: { x: 50, y: 20, w: 60, h: 30 } } }]
      })
    ).toThrow('frame');
  });

  it('exports layered curves and editable annotations and rejects malformed drawing batches atomically', () => {
    const source = openDocument(deckFromTheme(officeThemePackage('studio'), '封面'), host);
    const drawing = [
      {
        kind: 'path' as const,
        name: '两股材料 & 证据',
        x: 10,
        y: 30,
        w: 65,
        h: 50,
        path: 'M 0 0 C 45 0 48 70 100 68 L 100 94 Q 45 98 0 18 Z',
        fill: 'accent1',
        gradientTo: '#75DCC5',
        opacity: 78
      },
      {
        kind: 'text' as const,
        name: '批注',
        x: 60,
        y: 65,
        w: 28,
        h: 14,
        text: '人工核对',
        size: 21,
        bold: true,
        color: 'dk1'
      }
    ];
    const generate = () =>
      composeDeck({
        title: '证据',
        theme: 'studio',
        designMode: 'newTheme',
        slides: [{ clientRef: 'evidence', title: '两份凭证', layout: 'canvas', drawing }]
      });
    const result = applyCommands(source, generate(), host);
    const reopened = openDocument(result.output, host);
    const slide = reopened.model.slides[1]!;
    expect(slide.elements.map((e) => e.name)).toEqual(['Title', '两股材料 & 证据', '批注']);
    const xml = new TextDecoder().decode(reopened.parts.get(slide.partName));
    for (const tag of ['a:cubicBezTo', 'a:quadBezTo', 'a:gradFill', 'a:alpha val="78000"'])
      expect(xml).toContain(tag);
    const svg = renderSvg(displayList(reopened.model, slide.slideId, reopened.parts));
    expect(svg).toContain('linearGradient');
    expect(svg).toContain('人工核对');
    const annotation = slide.elements[2]!;
    const edited = applyCommands(
      reopened,
      [
        {
          type: 'replaceText',
          elementId: annotation.elementId,
          expectedText: '人工核对',
          text: '主管复核'
        }
      ],
      host
    );
    expect(openDocument(edited.output, host).model.slides[1]!.elements[2]!.text).toBe('主管复核');
    drawing[0]!.path = 'M 0 0 C 10 10 25';
    expect(generate).toThrow('路径');
    expect(source.model.slides).toHaveLength(1);
  });
  it('allows a slide-space path and rejects partially specified geometry', () => {
    const layer = {
      kind: 'path' as const,
      name: '导线',
      path: 'M 5 50 L 90 50',
      stroke: 'accent1'
    };
    const slide = {
      title: '传感器',
      clientRef: 'diagram',
      layout: 'canvas' as const,
      drawing: [layer]
    };
    const plan = {
      title: '装置',
      theme: 'plain' as const,
      designMode: 'newTheme' as const,
      slides: [slide]
    };
    expect(composeDeck(plan)).toContainEqual({
      type: 'insertDrawing',
      slideId: 'diagram',
      layers: [layer]
    });
    expect(() =>
      composeDeck({
        ...plan,
        slides: [{ ...slide, drawing: [{ ...layer, x: 5 } as typeof layer] }]
      })
    ).toThrow('位置');
  });

  it('moves loose annotations away from the title and symbols while keeping their internal labels', () => {
    const drawing = [
      { kind: 'rect' as const, name: '开关', x: 25, y: 28, w: 8, h: 14, fill: 'ink' },
      { kind: 'text' as const, name: '字母', text: 'A', size: 12, x: 26, y: 32, w: 6, h: 5 },
      { kind: 'text' as const, name: '图注', text: '俯视示意', size: 12, x: 8, y: 8, w: 20, h: 5 },
      {
        kind: 'text' as const,
        name: '开关说明',
        text: '经过开关时开始记录',
        size: 12,
        x: 17,
        y: 27,
        w: 28,
        h: 5
      }
    ];
    const slide = {
      clientRef: 'example',
      layout: 'canvas' as const,
      title: '采集装置',
      headline: { x: 6, y: 4, w: 70, h: 9, size: 24 },
      drawing
    };
    const layers = (autoPlaceLabels: boolean) =>
      composeDeck({
        title: '交接',
        theme: 'plain',
        designMode: 'newTheme',
        slides: [{ ...slide, autoPlaceLabels }]
      }).find((command) => command.type === 'insertDrawing')!.layers;
    expect(layers(false)).toEqual(drawing);
    const placed = layers(true);
    expect(placed.slice(0, 2)).toEqual(drawing.slice(0, 2));
    expect(placed[2]?.y).toBeGreaterThanOrEqual(13);
    expect(placed[3]).not.toEqual(drawing[3]);
    expect(placed.map((layer) => layer.text)).toEqual(drawing.map((layer) => layer.text));
  });

  it('compiles multiple authorized pictures as editable native objects with separate crop, order and aspect ratio', () => {
    const photo = PNG.sync.write(new PNG({ width: 180, height: 40 }));
    const screen = jpeg.encode({
      width: 20,
      height: 40,
      data: Buffer.alloc(20 * 40 * 4, 128)
    }).data;
    const assetHost = createNodeHost({
      approvedAssets: new Map([
        ['photo', photo],
        ['screen', Buffer.from(screen)]
      ])
    });
    const source = openDocument(deckFromTheme(officeThemePackage('plain'), 'Pictures'), assetHost);
    const frame = { x: 0, y: 0, w: 100, h: 100 };
    const commands = composeDeck({
      title: 'Pictures',
      theme: 'plain',
      designMode: 'newTheme',
      slides: [
        {
          clientRef: 'gallery',
          title: 'Evidence',
          layout: 'canvas',
          images: [
            {
              assetId: 'photo',
              name: 'Wide photo',
              frame,
              picture: { fit: 'cover', focusX: 100, behindText: true }
            },
            {
              assetId: 'screen',
              name: 'Full screenshot',
              frame: { x: 50, y: 25, w: 40, h: 50 },
              picture: { fit: 'contain' }
            }
          ]
        }
      ]
    });
    const doc = openDocument(applyCommands(source, commands, assetHost).output, assetHost);
    const slide = doc.model.slides[1]!;
    const xml = new TextDecoder().decode(doc.parts.get(slide.partName)!);
    expect(xml.indexOf('Wide photo')).toBeLessThan(xml.indexOf('Evidence'));
    expect(xml.indexOf('Evidence')).toBeLessThan(xml.indexOf('Full screenshot'));
    expect(xml).toMatch(
      /<a:blip r:embed="[^"]+"\/><a:srcRect l="[1-9][0-9]*" t="0" r="0" b="0"\/>/
    );
    const picture = slide.elements.find((e) => e.name === 'Full screenshot')!;
    expect(picture.cxEmu! / picture.cyEmu!).toBeCloseTo(0.5);
    const list = displayList(doc.model, slide.slideId, doc.parts);
    expect(list.items.find((item) => item.crop)?.crop?.l).toBeCloseTo(1 - 16 / 9 / 4.5, 3);
    expect(renderSvg(list)).toContain('<clipPath');
    expect(() => applyCommands(source, commands, host)).toThrow();
  });

  it('opens a data page with both the chart and its editable records visible', () => {
    const source = openDocument(deckFromTheme(officeThemePackage('plain'), '调试'), host);
    const plan = composeDeck({
      title: '调试',
      theme: 'plain',
      designMode: 'newTheme',
      slides: [
        {
          clientRef: 'samples',
          layout: 'data',
          title: '采集时长',
          chart: {
            chartType: 'column',
            categories: ['一', '二', '三'],
            series: [{ name: '毫秒', values: [38, 47, 41] }]
          },
          table: {
            rows: 3,
            columns: 2,
            cells: [
              ['记录', '毫秒'],
              ['第一次', '38'],
              ['第二次', '47']
            ]
          }
        }
      ]
    });
    const reopened = openDocument(applyCommands(source, plan, host).output, host);
    const rethemed = applyCommands(reopened, [{ type: 'rearrangeTheme', theme: 'launch' }], host);
    for (const doc of [reopened, openDocument(rethemed.output, host)]) {
      const slide = doc.model.slides[1]!;
      const chart = slide.elements.find((element) => element.name.startsWith('Chart '))!;
      const table = slide.elements.find((element) => element.name.startsWith('Table '))!;
      expect(chart.xEmu! + chart.cxEmu!).toBeLessThan(table.xEmu!);
      const xml = new TextDecoder().decode(doc.parts.get(slide.partName)!);
      expect(xml).toContain('>47</a:t>');
      const widths = Array.from(xml.matchAll(/<a:gridCol w="(\d+)"/g), (match) => Number(match[1]));
      expect(widths.reduce((sum, width) => sum + width, 0)).toBe(table.cxEmu);
    }
  });

  it('keeps a diagram caption and a quoted handoff on the visible slides', () => {
    const source = openDocument(deckFromTheme(officeThemePackage('briefing'), '交接'), host);
    const caption = ['箱子从左向右移动。', '相机位于输送带上方。', 'A 触发开始。', 'B 触发结束。'];
    const quote = '“外壳已经破损，我想退货。”';
    const commands = composeDeck({
      title: '交接',
      theme: 'briefing',
      designMode: 'newTheme',
      slides: [
        {
          clientRef: 'equipment',
          layout: 'canvas',
          title: '装置',
          bullets: caption,
          drawing: [{ kind: 'ellipse', name: '镜头', x: 30, y: 25, w: 6, h: 8, fill: 'ink' }]
        },
        {
          clientRef: 'case',
          layout: 'swimlane',
          title: '来件',
          blocks: [
            { heading: '客户', body: quote },
            { heading: '助手', body: '核对订单' },
            { heading: '助手', body: '起草补件请求' },
            { heading: '客服', body: '确认后发送' }
          ]
        }
      ]
    });
    const slides = openDocument(applyCommands(source, commands, host).output, host).model.slides;
    expect(slides[1]?.elements.map((el) => el.text).join('\n')).toContain(caption.join('\n'));
    expect(slides[2]?.elements.map((el) => el.text)).toContain(quote);
  });

  it('fits a compact canvas title before drawing and retains the contrasting theme stroke', () => {
    const source = openDocument(deckFromTheme(officeThemePackage('plain'), '封面'), host);
    const plan = composeDeck({
      title: '交接',
      theme: 'plain',
      designMode: 'newTheme',
      slides: [
        {
          layout: 'canvas',
          clientRef: 'drawing',
          title: '装置位置关系（俯视）',
          headline: { x: 8, y: 4, w: 84, h: 8, size: 22 },
          drawing: [{ kind: 'path', name: '视线', path: 'M 50 28 L 50 40', stroke: 'soft' }]
        }
      ]
    });
    const next = openDocument(applyCommands(source, plan, host).output, host);
    const page = next.model.slides.at(-1)!;
    expect(page.elements[0]?.text).toBe('装置位置关系（俯视）');
    expect(new TextDecoder().decode(next.parts.get(page.partName))).toContain('val="accent2"');
  });

  it('reuses lanes on return and attaches each native handoff to the adjacent editable steps', () => {
    const source = openDocument(deckFromTheme(officeThemePackage('launch'), '封面'), host);
    const blocks = [
      { heading: '客户', body: '提交报损' },
      { heading: '客服', body: '核对凭证' },
      { heading: '客服', body: '联系客户' },
      { heading: '客户', body: '补交照片' },
      { heading: '负责人', body: '确认退款' }
    ];
    const generate = (steps: typeof blocks) =>
      applyCommands(
        source,
        composeDeck({
          title: '退货',
          theme: 'launch',
          designMode: 'newTheme',
          slides: [{ title: '退货交接', clientRef: 'case', layout: 'swimlane', blocks: steps }]
        }),
        host
      );
    const reopened = openDocument(generate(blocks).output, host);
    const slide = reopened.model.slides[1]!;
    const steps = slide.elements.filter((el) => /^Step /.test(el.name));
    expect(steps.map((el) => el.text)).toEqual(blocks.map((block) => block.body));
    expect(slide.elements.filter((el) => /^Lane owner/.test(el.name)).map((el) => el.text)).toEqual(
      ['客户', '客服', '负责人']
    );
    expect(steps[0]?.yEmu).toBe(steps[3]?.yEmu);
    expect(steps[0]!.xEmu).toBeLessThan(steps[3]!.xEmu);
    const xml = new TextDecoder().decode(reopened.parts.get(slide.partName));
    steps
      .slice(1)
      .forEach((step, i) =>
        expect(xml).toContain(
          `<a:stCxn id="${steps[i]!.sourceId}" idx="3"/><a:endCxn id="${step.sourceId}" idx="1"/>`
        )
      );
    const list = displayList(reopened.model, slide.slideId, reopened.parts);
    expect(list.items.filter((item) => item.triangleEnd)).toHaveLength(4);
    expect(renderSvg(list)).toContain('marker-end=');
    expect(() => generate([blocks[0]!, blocks[0]!])).toThrow('不同角色');
    expect(() => generate([blocks[0]!, { heading: '客服', body: '核对材料'.repeat(40) }])).toThrow(
      '放不下'
    );
  });

  it('marks overflowing text and slides that have neither title nor body', () => {
    const crowded = inspectDocument(
      openDocument(
        presentationWithSlide(
          'briefing',
          'quote',
          { title: '一句' },
          { name: 'Note', text: '经营情况'.repeat(40) }
        ),
        host
      )
    );
    expect(crowded.slides[0]?.elements.find((item) => item.name === 'Note')?.overflow).toBe(true);
    expect(crowded.slides[0]?.empty).toBe(false);
    const blank = inspectDocument(
      openDocument(presentationWithSlide('briefing', 'end', { title: '' }), host)
    );
    expect(blank.slides[0]?.empty).toBe(true);
    expect(blank.slides[0]?.elements.find((item) => item.name === 'Title')?.overflow).toBe(false);
  });

  it('turns a text page into a chart on the data layout', () => {
    const opened = openDocument(
      presentationWithSlide('briefing', 'bullets', { title: '收入', bodies: ['一 | 二'] }),
      host
    );
    const slideId = opened.model.slides[0]?.slideId;
    if (!slideId) throw new Error('missing slide');
    const result = applyCommands(
      opened,
      [
        { type: 'setSlideLayout', slideId, layout: 'data' },
        {
          type: 'insertChart',
          slideId,
          clientRef: 'chart',
          chartType: 'column',
          categories: ['一', '二'],
          series: [{ name: '收入', values: [1, 2] }]
        }
      ],
      host
    );
    const next = openDocument(result.output, host);
    const xml = new TextDecoder().decode(next.parts.get(next.model.slides[0]!.partName)!);
    expect(xml).toContain('收入');
    expect(xml).toContain('<p:ph type="chart" idx="2"/>');
    expect(xml).toContain('x="540000"');
    expect(xml).toContain('cy="2800000"');
  });

  it('uses the theme table style for new tables and the built-in style otherwise', () => {
    const packaged = new TextDecoder().decode(officeThemePackage('briefing'));
    expect(packaged).toContain('styleName="ThemeTable"');
    expect(packaged).toContain(OFFICE_THEME_TABLE_STYLE);
    expect(packaged).toContain('<a:schemeClr val="accent1"/>');
    const opened = openDocument(
      presentationWithSlide('briefing', 'bullets', { title: '季度回顾', bodies: ['一行'] }),
      host
    );
    const slideId = opened.model.slides[0]?.slideId;
    if (!slideId) throw new Error('missing slide');
    const themed = applyCommands(
      opened,
      [
        {
          type: 'insertTable',
          slideId,
          clientRef: 't1',
          rows: 2,
          columns: 2,
          xEmu: 600000,
          yEmu: 1500000,
          cxEmu: 6000000,
          cyEmu: 2000000
        },
        {
          type: 'insertChart',
          slideId,
          clientRef: 'c1',
          chartType: 'column',
          categories: ['一', '二'],
          series: [{ name: '收入', values: [1, 2] }],
          xEmu: 600000,
          yEmu: 1500000,
          cxEmu: 6000000,
          cyEmu: 2000000
        }
      ],
      host
    );
    const themedXml = new TextDecoder().decode(themed.output);
    expect(themedXml).toContain(OFFICE_THEME_TABLE_STYLE);
    expect(themedXml).toContain('<c:style val="10"/>');
    const launch = openDocument(presentationWithSlide('launch', 'data', { title: '收入' }), host);
    const launchId = launch.model.slides[0]?.slideId;
    if (!launchId) throw new Error('missing launch slide');
    const launchChart = applyCommands(
      launch,
      [
        {
          type: 'insertChart',
          slideId: launchId,
          clientRef: 'bars',
          chartType: 'column',
          categories: ['一', '二'],
          series: [{ name: '收入', values: [1, 2] }]
        }
      ],
      host
    );
    expect(new TextDecoder().decode(launchChart.output)).toContain('<c:style val="34"/>');
    const launchSheet = xlsxEngine.apply(xlsxEngine.create('汇总', 'launch').document, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B3',
        values: [
          ['项目', '金额'],
          ['收入', 12],
          ['成本', 5]
        ]
      }
    ]);
    const launchWorkbook = xlsxEngine.apply(launchSheet.document, [
      { type: 'insertChart', sheetId: 's1', range: 'A1:B3', title: '收支' }
    ]);
    expect(new TextDecoder().decode(launchWorkbook.document)).toContain('<c:style val="34"/>');
    const plain = openDocument(createPresentation('验收'), host);
    const plainId = plain.model.slides[0]?.slideId;
    if (!plainId) throw new Error('missing slide');
    const builtin = applyCommands(
      plain,
      [
        {
          type: 'insertTable',
          slideId: plainId,
          clientRef: 't1',
          rows: 2,
          columns: 2,
          xEmu: 600000,
          yEmu: 1500000,
          cxEmu: 6000000,
          cyEmu: 2000000
        }
      ],
      host
    );
    expect(new TextDecoder().decode(builtin.output)).toContain(
      '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}'
    );
  });

  it('reports the layouts stored in a shipped presentation', () => {
    const view = inspectDocument(
      openDocument(presentationWithSlide('briefing', 'cover', { title: '封面' }), host)
    );
    expect(view.layouts).toEqual([
      'cover',
      'agenda',
      'section',
      'bullets',
      'columns',
      'comparison',
      'picture',
      'data',
      'quote',
      'end',
      'steps',
      'case-study',
      'decision',
      'branch',
      'architecture',
      'pipeline',
      'cycle',
      'exhibit',
      'swimlane',
      'canvas',
      'figure'
    ]);
  });

  it('gives each theme a different title box', () => {
    const boxes = OFFICE_THEME_IDS.map(
      (id) => titleBox(presentationWithSlide(id, 'cover', { title: '封面' })).yEmu
    );
    expect(new Set(boxes).size).toBeGreaterThan(1);
  });

  it('refuses content that does not fit the placeholder', () => {
    expect(() =>
      presentationWithSlide('plain', 'section', {
        title: '这是一段明显超过版心的超长标题'.repeat(40)
      })
    ).toThrow(OfficeError);
  });

  it('rearranges onto another theme and lists a free shape', () => {
    const source = presentationWithSlide(
      'briefing',
      'bullets',
      { title: '保留', bodies: ['第一条'] },
      { name: '备注框', text: '自由形状' }
    );
    expect(() =>
      rearrangeTheme(source, 'launch', { sha256: host.sha256, inflate: host.inflate })
    ).toThrow('主题文件不在当前宿主里。');
    const moved = rearrangeTheme(source, 'launch', host);
    expect(moved.unmatched).toEqual(['备注框']);
    const title = titleBox(moved.bytes);
    expect(title.text).toBe('保留');
    expect(title.yEmu).not.toBe(280000);
    const decoded = new TextDecoder().decode(moved.bytes);
    expect(decoded).toContain('科技发布');
  });

  it('rearranges through the document command and lists the free shape', () => {
    const opened = openDocument(
      presentationWithSlide(
        'briefing',
        'bullets',
        { title: '保留', bodies: ['第一条'] },
        { name: '备注框', text: '自由形状' }
      ),
      host
    );
    const result = applyCommands(opened, [{ type: 'rearrangeTheme', theme: 'launch' }], host);
    expect(result.allocatedIds['unmatched']).toBe('备注框');
    const title = titleBox(result.output);
    expect(title.text).toBe('保留');
    expect(title.yEmu).not.toBe(280000);
    expect(new TextDecoder().decode(result.output)).toContain('科技发布');
  });

  it('rearranges from the theme file supplied by the host', () => {
    const marked = recolorStoredPart(
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/themes/briefing.pptx',
          import.meta.url
        )
      ),
      'ppt/theme/theme1.xml',
      (xml) => xml.replaceAll('商务汇报', '文件主题')
    );
    const source = presentationWithSlide('launch', 'bullets', {
      title: '保留',
      bodies: ['第一条']
    });
    const moved = rearrangeTheme(source, 'briefing', { ...host, themePackage: () => marked });
    const xml = new TextDecoder().decode(moved.bytes);
    expect(xml).toContain('文件主题');
    expect(xml).not.toContain('科技发布');
    expect(titleBox(moved.bytes).text).toBe('保留');
  });

  it('reports a placeholder the new layout cannot host', () => {
    const bytes = presentationWithSlide('briefing', 'cover', {
      title: '季度回顾',
      bodies: ['副题']
    });
    const opened = openDocument(bytes, host);
    const slideId = opened.model.slides[0]?.slideId;
    if (!slideId) throw new Error('missing slide');
    const applied = pptxEngine.apply(
      bytes,
      [{ type: 'setSlideLayout', slideId, layout: 'section' }],
      host,
      new Map()
    );
    const metadata = applied.metadata as { allocatedIds?: { unmatched?: string } };
    expect(metadata.allocatedIds?.unmatched).toBe('Body 1');
    expect(titleBox(applied.document).text).toBe('季度回顾');
  });

  it('moves one slide onto another layout and keeps its text', () => {
    const opened = openDocument(
      presentationWithSlide('briefing', 'cover', { title: '季度回顾' }),
      host
    );
    const slideId = opened.model.slides[0]?.slideId;
    if (!slideId) throw new Error('missing slide');
    const result = applyCommands(
      opened,
      [{ type: 'setSlideLayout', slideId, layout: 'bullets' }],
      host
    );
    const title = titleBox(result.output);
    expect(title.text).toBe('季度回顾');
    expect(title.yEmu).toBe(280000);
    expect(title.transformEditable).toBe(false);
  });

  it('inserts a picture page into the named layout', () => {
    const opened = openDocument(deckFromTheme(officeThemePackage('briefing'), '封面'), host);
    const result = applyCommands(
      opened,
      [
        {
          type: 'insertSlide',
          clientRef: 'picture',
          title: '季度回顾',
          layout: 'picture',
          theme: 'briefing',
          bullets: ['经营情况']
        }
      ],
      host,
      { singleSlide: true }
    );
    const next = openDocument(result.output, host);
    const title = next.model.slides[1]?.elements.find((item) => item.name === 'Title');
    expect(title?.text).toBe('季度回顾');
    expect(title?.yEmu).toBe(240000);
  });

  it('inserts the next page into the named layout', () => {
    const opened = openDocument(deckFromTheme(officeThemePackage('briefing'), '封面'), host);
    const result = applyCommands(
      opened,
      [
        {
          type: 'insertSlide',
          clientRef: 'page',
          title: '要点',
          layout: 'bullets',
          theme: 'briefing',
          bullets: ['收入增长', '成本下降']
        }
      ],
      host,
      { singleSlide: true }
    );
    const next = openDocument(result.output, host);
    const title = next.model.slides[1]?.elements.find((item) => item.name === 'Title');
    expect(title?.yEmu).toBe(280000);
    expect(title?.text).toBe('要点');
    expect(title?.transformEditable).toBe(false);
    const slide = next.model.slides[1]!;
    const xml = new TextDecoder().decode(next.parts.get(slide.partName));
    expect(xml).toMatch(
      /收入增长<\/a:t>.*?<a:spcBef><a:spcPts val="[1-9]\d*"\/><\/a:spcBef>.*?成本下降<\/a:t>/s
    );
  });

  it('reads the shipped briefing file', () => {
    const shipped = new Uint8Array(
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/themes/briefing.pptx',
          import.meta.url
        )
      )
    );
    expect(titleBox(deckFromTheme(shipped, '封面')).yEmu).toBe(114 * 12700);
    const word = new TextDecoder().decode(
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/themes/briefing.docx',
          import.meta.url
        )
      )
    );
    expect(word).toContain('Heading1');
    expect(word).toContain('Heading3');
    expect(word).toContain('ListNumber');
    expect(word).toContain('numbering.xml');
    expect(word).toContain('w:numFmt w:val="decimal"');
    expect(word).toContain('ThemeTable');
    expect(word).toContain('header1.xml');
    expect(word).toContain('header3.xml');
    expect(word).toContain('w:evenAndOddHeaders');
    expect(word).toContain('w:type="even"');
    expect(word).toContain('footer3.xml');
    expect(word).toContain('w:footerReference w:type="even"');
    expect(word).toContain('w:styleId="Subtitle"');
    expect(word).toContain('w:titlePg');
    expect(word).toContain('w:top="3600"');
    expect(word).toContain('w:top="1440"');
  });

  it('gives each shipped Word theme its own list and the studio body two columns', () => {
    const text = (id: string, part: string) => {
      const bytes = readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/themes/${id}.docx`,
          import.meta.url
        )
      );
      const entry = parseZip(bytes).entries.find((item) => item.name === part);
      if (!entry) throw new Error(`missing ${part}`);
      return new TextDecoder().decode(readPartBytes(entry, host));
    };
    expect(text('briefing', 'word/numbering.xml')).toContain('w:val="decimal"');
    expect(text('briefing', 'word/numbering.xml')).toContain('w:val="%1."');
    expect(text('launch', 'word/numbering.xml')).toContain('w:val="decimalZero"');
    expect(text('defense', 'word/numbering.xml')).toContain('w:val="upperRoman"');
    expect(text('civic', 'word/numbering.xml')).toContain('w:val="chineseCounting"');
    expect(text('civic', 'word/numbering.xml')).toContain('w:val="%1、"');
    expect(text('studio', 'word/numbering.xml')).toContain('w:val="lowerLetter"');
    expect(text('plain', 'word/numbering.xml')).toContain('w:val="（%1）"');
    const studio = text('studio', 'word/document.xml');
    expect(studio).toContain('w:num="2"');
    expect(studio).toContain('w:num="1"');
    expect(text('briefing', 'word/document.xml')).not.toContain('w:num="2"');
  });

  it('gives each shipped theme its own table borders', () => {
    const part = (id: string, extension: string, name: string) => {
      const bytes = readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/themes/${id}.${extension}`,
          import.meta.url
        )
      );
      const entry = parseZip(bytes).entries.find((item) => item.name === name);
      if (!entry) throw new Error(`missing ${name}`);
      return new TextDecoder().decode(readPartBytes(entry, host));
    };
    const briefing = part('briefing', 'docx', 'word/styles.xml');
    expect(briefing).toContain('w:insideH w:val="single"');
    expect(briefing).toContain('w:fill="8C3A2F"');
    const launch = part('launch', 'docx', 'word/styles.xml');
    expect(launch).toContain('w:insideH w:val="nil"');
    expect(launch).toContain('w:bottom w:val="single" w:sz="12" w:space="0" w:color="3DDCFF"');
    expect(launch).not.toContain('w:fill="3DDCFF"');
    expect(part('defense', 'docx', 'word/styles.xml')).toContain('w:insideV w:val="nil"');
    expect(part('civic', 'docx', 'word/styles.xml')).toContain('w:type="band1Horz"');
    expect(part('studio', 'docx', 'word/styles.xml')).toContain('w:insideH w:val="nil"');
    expect(part('plain', 'docx', 'word/styles.xml')).toContain('w:top w:val="nil"');
    expect(part('briefing', 'pptx', 'ppt/tableStyles.xml')).toContain('<a:band1H>');
    expect(part('launch', 'pptx', 'ppt/tableStyles.xml')).not.toContain('<a:band1H>');
    expect(part('defense', 'pptx', 'ppt/tableStyles.xml')).not.toContain('<a:band1H>');
    expect(part('civic', 'pptx', 'ppt/tableStyles.xml')).toContain('<a:lastRow>');
    expect(part('studio', 'pptx', 'ppt/tableStyles.xml')).toContain('<a:noFill/>');
    expect(part('plain', 'pptx', 'ppt/tableStyles.xml')).not.toContain('<a:band1H>');
    const elementOrder: Record<string, string[]> = {
      tcBdr: ['left', 'right', 'top', 'bottom', 'insideH', 'insideV'],
      tblStyle: ['wholeTbl', 'band1H', 'lastRow', 'firstRow']
    };
    for (const theme of OFFICE_THEME_IDS) {
      const xml = part(theme, 'pptx', 'ppt/tableStyles.xml');
      walkElements(parseXml(new TextEncoder().encode(xml)), (node) => {
        const order = elementOrder[node.localName];
        if (!order) return;
        const names = node.children.flatMap((child) =>
          child.kind === 'element' && order.includes(child.localName) ? [child.localName] : []
        );
        expect(names, `${theme} ${node.localName}`).toEqual(
          order.filter((name) => names.includes(name))
        );
      });
    }
  });

  it('records each presentation table border and chart style in the manifest', () => {
    const expected: Record<string, { note: string; chart: number }> = {
      briefing: { note: '全框线 表头填充 隔行填色', chart: 10 },
      launch: { note: '上下边线 表头下边线', chart: 34 },
      defense: { note: '上下边线 表头填充', chart: 18 },
      civic: { note: '全框线 表头填充 隔行填色 末行上边线', chart: 2 },
      studio: { note: '外框 表头填充', chart: 42 },
      plain: { note: '下边线 表头加粗', chart: 5 }
    };
    for (const [id, want] of Object.entries(expected)) {
      const bytes = readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/themes/${id}.pptx`,
          import.meta.url
        )
      );
      const manifest = JSON.parse(
        draftTemplateManifest('pptx', inspectDocument(openDocument(bytes, host)))
      ) as {
        tableStyles?: Array<{ name?: string; note?: string }>;
        styles?: Array<{ name?: string; note?: string }>;
      };
      expect(manifest.tableStyles?.find((item) => item.name === 'ThemeTable')?.note).toBe(
        want.note
      );
      expect(manifest.styles?.find((item) => item.name === '图表')?.note).toBe(
        `样式 ${want.chart}`
      );
    }
  });

  it('records each picture mask and crop on the theme layout', () => {
    const note = (id: string) => {
      const bytes = readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/themes/${id}.pptx`,
          import.meta.url
        )
      );
      return listThemeLayouts(bytes, host).find((item) => item.name === 'picture')?.note;
    };
    expect(note('briefing')).toBe('圆角 裁切 左 8% 上 6% 右 8% 下 6%');
    expect(note('launch')).toBe('直角 裁切 上 12%');
    expect(note('defense')).toBe('椭圆 裁切 左 10% 上 10% 右 10% 下 10%');
    expect(note('civic')).toBe('同侧圆角 裁切 左 4% 上 4% 右 4% 下 4%');
    expect(note('studio')).toBe('切角 裁切 左 15% 下 8%');
    expect(note('plain')).toBe('直角 裁切 左 2% 上 2% 右 2% 下 2%');
  });

  it('gives each shipped Word theme its own quote style', () => {
    const quote = (id: string) => {
      const bytes = readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/themes/${id}.docx`,
          import.meta.url
        )
      );
      const entry = parseZip(bytes).entries.find((item) => item.name === 'word/styles.xml');
      if (!entry) throw new Error('missing styles');
      const xml = new TextDecoder().decode(readPartBytes(entry, host));
      const start = xml.indexOf('w:styleId="Quote"');
      const end = xml.indexOf('w:styleId="Caption"');
      if (start < 0 || end < start) throw new Error('missing quote style');
      return xml.slice(start, end);
    };
    expect(quote('briefing')).toContain('<w:i/>');
    expect(quote('briefing')).toContain('w:left w:val="single"');
    expect(quote('launch')).not.toContain('<w:i/>');
    expect(quote('launch')).toContain(`w:val="${readableThemeText('3DDCFF')}"`);
    expect(quote('launch')).not.toContain('w:pBdr');
    expect(quote('defense')).toContain('w:left="720"');
    expect(quote('defense')).not.toContain('w:pBdr');
    expect(quote('civic')).not.toContain('<w:i/>');
    expect(quote('civic')).toContain('w:left w:val="single"');
    expect(quote('studio')).toContain('<w:i/>');
    expect(quote('studio')).toContain('w:left="200"');
    expect(quote('plain')).not.toContain('<w:i/>');
    expect(quote('plain')).toContain('w:left="420"');
    expect(quote('plain')).not.toContain('w:color');
    const note = (theme: string) => {
      const inspected = docxEngine.inspect(docxEngine.create('周报', theme).document);
      const styles = inspected.metadata['styles'];
      if (!Array.isArray(styles)) throw new Error('missing styles');
      const found = styles.find(
        (item) => item && typeof item === 'object' && (item as { id?: unknown }).id === 'Quote'
      ) as { note?: unknown } | undefined;
      return typeof found?.note === 'string' ? found.note : '';
    };
    expect(note('briefing')).toContain('斜体');
    expect(note('briefing')).toContain('左边线');
    expect(note('launch')).not.toContain('斜体');
    expect(note('launch')).toContain(`#${readableThemeText('3DDCFF')}`);
    expect(note('plain')).toBe('缩进 420');
  });

  it('gives each shipped Word theme its own type scale', () => {
    const size = (id: string, styleId: string) => {
      const bytes = readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/themes/${id}.docx`,
          import.meta.url
        )
      );
      const entry = parseZip(bytes).entries.find((item) => item.name === 'word/styles.xml');
      if (!entry) throw new Error('missing styles');
      const xml = new TextDecoder().decode(readPartBytes(entry, host));
      const start = xml.indexOf(`w:styleId="${styleId}"`);
      const found = xml.slice(start, start + 280).match(/w:sz w:val="(\d+)"/);
      if (start < 0 || !found) throw new Error(`missing ${styleId}`);
      return found[1];
    };
    const point = (theme: string, styleId: string) => {
      const inspected = docxEngine.inspect(docxEngine.create('周报', theme).document);
      const styles = inspected.metadata['styles'];
      if (!Array.isArray(styles)) throw new Error('missing styles');
      const found = styles.find(
        (item) => item && typeof item === 'object' && (item as { id?: unknown }).id === styleId
      ) as { note?: unknown } | undefined;
      return typeof found?.note === 'string' ? found.note : '';
    };
    expect(size('briefing', 'Title')).toBe('56');
    expect(size('launch', 'Title')).toBe('64');
    expect(size('defense', 'Title')).toBe('52');
    expect(size('civic', 'Title')).toBe('44');
    expect(size('studio', 'Title')).toBe('72');
    expect(size('plain', 'Title')).toBe('40');
    expect(size('launch', 'Normal')).toBe('18');
    expect(size('defense', 'Normal')).toBe('24');
    expect(size('plain', 'Caption')).toBe('18');
    expect(size('studio', 'Caption')).toBe('18');
    expect(point('briefing', 'Title')).toContain('28 磅');
    expect(point('launch', 'Title')).toContain('32 磅');
    expect(point('studio', 'Title')).toContain('36 磅');
    expect(point('plain', 'Normal')).toBe('10 磅');
    expect(point('launch', 'Normal')).toBe('9 磅');
    expect(point('defense', 'Normal')).toBe('12 磅');
  });

  it('records each Word table style border in the manifest', () => {
    const note = (theme: string) => {
      const inspected = docxEngine.inspect(docxEngine.create('周报', theme).document);
      const profile = inspected.metadata['templateProfile'] as
        { tableStyles?: unknown } | undefined;
      const rows = profile?.tableStyles;
      if (!Array.isArray(rows)) throw new Error('missing table styles');
      const found = rows.find(
        (item) =>
          item &&
          typeof item === 'object' &&
          (item as { styleId?: unknown }).styleId === 'ThemeTable'
      ) as { note?: unknown } | undefined;
      return typeof found?.note === 'string' ? found.note : '';
    };
    expect(note('briefing')).toBe('全框线 表头填充');
    expect(note('launch')).toBe('上下边线 表头下边线');
    expect(note('defense')).toBe('上下边线 表头填充');
    expect(note('civic')).toBe('全框线 表头填充 隔行填色');
    expect(note('studio')).toBe('外框 表头填充');
    expect(note('plain')).toBe('下边线 表头加粗');
    const manifest = JSON.parse(
      draftTemplateManifest(
        'docx',
        docxEngine.inspect(docxEngine.create('周报', 'launch').document).metadata
      )
    ) as { tableStyles: Array<{ styleId?: string; note?: string }> };
    expect(manifest.tableStyles.find((item) => item.styleId === 'ThemeTable')?.note).toBe(
      '上下边线 表头下边线'
    );
  });

  it('gives each shipped Word theme its own header and footer alignment', () => {
    const part = (id: string, name: string) => {
      const bytes = readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/themes/${id}.docx`,
          import.meta.url
        )
      );
      const entry = parseZip(bytes).entries.find((item) => item.name === name);
      if (!entry) throw new Error(`missing ${name}`);
      return new TextDecoder().decode(readPartBytes(entry, host));
    };
    expect(part('briefing', 'word/header1.xml')).toContain('w:jc w:val="right"');
    expect(part('briefing', 'word/header1.xml')).not.toContain('w:pBdr');
    expect(part('briefing', 'word/footer1.xml')).toContain('w:jc w:val="center"');
    expect(part('launch', 'word/header1.xml')).toContain('w:jc w:val="left"');
    expect(part('launch', 'word/header1.xml')).toContain('w:pBdr');
    expect(part('launch', 'word/footer1.xml')).toContain('w:jc w:val="right"');
    expect(part('defense', 'word/header1.xml')).toContain('w:jc w:val="center"');
    expect(part('defense', 'word/header3.xml')).toContain('w:jc w:val="center"');
    expect(part('civic', 'word/header1.xml')).toContain('w:pBdr');
    expect(part('civic', 'word/footer1.xml')).toContain('w:jc w:val="right"');
    expect(part('studio', 'word/footer1.xml')).toContain('w:jc w:val="left"');
    expect(part('plain', 'word/header1.xml')).toContain('w:jc w:val="center"');
    expect(part('plain', 'word/header1.xml')).not.toContain('w:pBdr');
    expect(part('plain', 'word/header2.xml')).not.toContain('w:t');
  });

  it('records header alignment and the header rule in the Word manifest', () => {
    const headers = (theme: string) => {
      const inspected = docxEngine.inspect(docxEngine.create('周报', theme).document);
      const profile = inspected.metadata['templateProfile'];
      if (!profile || typeof profile !== 'object') throw new Error('missing profile');
      const rows = (profile as { headers?: unknown }).headers;
      if (!Array.isArray(rows)) throw new Error('missing headers');
      return rows as Array<{
        kind?: string;
        type?: string;
        align?: string;
        rule?: boolean;
        text?: string;
      }>;
    };
    const briefing = headers('briefing');
    const odd = briefing.find((item) => item.kind === 'header' && item.type === 'default');
    const even = briefing.find((item) => item.kind === 'header' && item.type === 'even');
    const first = briefing.find((item) => item.kind === 'header' && item.type === 'first');
    const footer = briefing.find((item) => item.kind === 'footer' && item.type === 'default');
    expect(odd).toMatchObject({ align: 'right', text: '商务汇报' });
    expect(odd?.rule).toBeUndefined();
    expect(even).toMatchObject({ align: 'left' });
    expect(first?.align).toBeUndefined();
    expect(footer).toMatchObject({ align: 'center' });
    const launch = headers('launch');
    expect(launch.find((item) => item.kind === 'header' && item.type === 'default')).toMatchObject({
      align: 'left',
      rule: true,
      text: '科技发布'
    });
    const manifest = JSON.parse(
      draftTemplateManifest(
        'docx',
        docxEngine.inspect(docxEngine.create('周报', 'launch').document).metadata
      )
    ) as { headers: Array<{ align?: string; rule?: boolean }> };
    expect(
      manifest.headers.find((item) => item.align === 'left' && item.rule === true)
    ).toBeTruthy();
  });

  it('records each Word theme page margin and column count', () => {
    const notes = (theme: string) => {
      const manifest = JSON.parse(
        draftTemplateManifest(
          'docx',
          docxEngine.inspect(docxEngine.create('周报', theme).document).metadata
        )
      ) as { sections?: Array<{ note?: string }> };
      return (manifest.sections ?? []).map((item) => item.note);
    };
    expect(notes('briefing')).toEqual([
      '封面 上 63.5 毫米 右 31.8 毫米 下 25.4 毫米 左 31.8 毫米 1 栏',
      '正文 上 25.4 毫米 右 31.8 毫米 下 25.4 毫米 左 31.8 毫米 1 栏'
    ]);
    expect(notes('launch')[1]).toBe('正文 上 20 毫米 右 25.4 毫米 下 20 毫米 左 25.4 毫米 1 栏');
    expect(notes('defense')[1]).toBe('正文 上 30 毫米 右 35 毫米 下 30 毫米 左 35 毫米 1 栏');
    expect(notes('civic')[1]).toBe('正文 上 25 毫米 右 30 毫米 下 25 毫米 左 30 毫米 1 栏');
    expect(notes('studio')[0]).toContain('1 栏');
    expect(notes('studio')[1]).toBe('正文 上 20 毫米 右 20 毫米 下 20 毫米 左 30 毫米 2 栏');
    expect(notes('plain')[1]).toBe('正文 上 25.4 毫米 右 25.4 毫米 下 25.4 毫米 左 25.4 毫米 1 栏');
  });

  it('does not call the unused body of a new Word theme an empty section', () => {
    for (const theme of ['briefing', 'launch', 'defense', 'civic', 'studio', 'plain']) {
      const issues = docxEngine.create('季度回顾', theme).metadata['issues'];
      expect(issues).toEqual([]);
    }
  });

  it('records each workbook style format and header rule', () => {
    const note = (theme: string, name: string) => {
      const inspected = xlsxEngine.inspect(xlsxEngine.create('汇总', theme).document);
      const rows = inspected.metadata['cellStyles'];
      if (!Array.isArray(rows)) throw new Error('missing cell styles');
      const found = rows.find(
        (item) => item && typeof item === 'object' && (item as { name?: unknown }).name === name
      ) as { note?: unknown } | undefined;
      return typeof found?.note === 'string' ? found.note : '';
    };
    expect(note('briefing', '数字')).toBe('#,##0.00');
    expect(note('briefing', '百分比')).toBe('0.00%');
    expect(note('briefing', '日期')).toBe('yyyy-mm-dd');
    expect(note('briefing', 'Header')).toBe('填充');
    expect(note('briefing', 'Total')).toBe('上边线');
    expect(note('launch', '数字')).toBe('#,##0');
    expect(note('launch', '百分比')).toBe('0%');
    expect(note('launch', '日期')).toBe('yyyy/mm/dd');
    expect(note('launch', 'Header')).toBe('上边线');
    expect(note('launch', 'Total')).toBe('填充');
    expect(note('defense', '数字')).toBe('0.00');
    expect(note('defense', '日期')).toBe('dd-mmm-yyyy');
    expect(note('defense', 'Header')).toBe('填充');
    expect(note('defense', 'Total')).toBe('上边线');
    expect(note('civic', '百分比')).toBe('0%');
    expect(note('civic', 'Header')).toBe('填充');
    expect(note('civic', 'Total')).toBe('填充');
    expect(note('studio', '日期')).toBe('m/d');
    expect(note('studio', 'Header')).toBe('上边线');
    expect(note('studio', 'Total')).toBe('上边线');
    expect(note('plain', '数字')).toBe('0');
    expect(note('plain', 'Header')).toBe('上边线');
    expect(note('plain', 'Total')).toBe('填充');
    const manifest = JSON.parse(
      draftTemplateManifest(
        'xlsx',
        xlsxEngine.inspect(xlsxEngine.create('汇总', 'launch').document).metadata
      )
    ) as { styles: Array<{ name?: string; note?: string }> };
    expect(manifest.styles.find((item) => item.name === '数字')?.note).toBe('#,##0');
    expect(manifest.styles.find((item) => item.name === 'Header')?.note).toBe('上边线');
    expect(manifest.styles.find((item) => item.name === '图表')?.note).toBe('样式 34');
    const briefing = JSON.parse(
      draftTemplateManifest(
        'xlsx',
        xlsxEngine.inspect(xlsxEngine.create('汇总', 'briefing').document).metadata
      )
    ) as { styles: Array<{ name?: string; note?: string }> };
    expect(briefing.styles.find((item) => item.name === '图表')?.note).toBe('样式 10');
  });

  it('gives each shipped workbook its own number formats and header rule', () => {
    const styles = (id: string) => {
      const bytes = readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/themes/${id}.xlsx`,
          import.meta.url
        )
      );
      const entry = parseZip(bytes).entries.find((item) => item.name === 'xl/styles.xml');
      if (!entry) throw new Error('missing styles');
      return new TextDecoder().decode(readPartBytes(entry, host));
    };
    const briefing = styles('briefing');
    expect(briefing).toContain('formatCode="yyyy-mm-dd"');
    expect(briefing).toContain('numFmtId="4"');
    expect(briefing).toContain('fillId="2" borderId="0" applyFont="1" applyFill="1" xfId="1"');
    expect(styles('launch')).toContain('formatCode="yyyy/mm/dd"');
    expect(styles('launch')).toContain('numFmtId="3"');
    expect(styles('launch')).not.toContain('applyFill="1" xfId="1"');
    expect(styles('defense')).toContain('formatCode="dd-mmm-yyyy"');
    expect(styles('defense')).toContain('numFmtId="2"');
    expect(styles('civic')).toContain('numFmtId="3"');
    expect(styles('civic')).toContain('applyFill="1" xfId="2"');
    expect(styles('studio')).toContain('formatCode="m/d"');
    expect(styles('plain')).toContain('numFmtId="1"');
    for (const id of ['briefing', 'launch', 'defense', 'civic', 'studio', 'plain']) {
      const xml = styles(id);
      expect(xml).toContain('cellStyle name="Header"');
      expect(xml).toContain('cellStyle name="Total"');
      expect(xml).toContain('cellStyle name="数字"');
      expect(xml).toContain('tableStyle name="ThemeTable"');
    }
  });

  it('fills every layout from the shipped briefing file', () => {
    const shipped = new Uint8Array(
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/themes/briefing.pptx',
          import.meta.url
        )
      )
    );
    const bytes = themeOverviewDeck(
      shipped,
      THEME_LAYOUTS.map((layout) => ({
        layout,
        title: layout === 'end' ? '谢谢' : '季度回顾',
        bodies:
          layout === 'swimlane'
            ? ['员工\n提交报表', '主管\n审批报表']
            : layout === 'cover' || layout === 'end' || layout === 'section' || layout === 'canvas'
              ? []
              : ['经营情况']
      }))
    );
    const opened = openDocument(bytes, host);
    expect(opened.model.slides).toHaveLength(THEME_LAYOUTS.length);
    expect(opened.model.slides[0]?.elements.find((item) => item.name === 'Title')?.text).toBe(
      '季度回顾'
    );
    expect(new TextDecoder().decode(bytes)).toContain('PingFang SC');
  });

  it('converts an absolute title into a placeholder and keeps decorations', () => {
    const legacy = new TextEncoder().encode(
      `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="1" y="2"/><a:ext cx="3" cy="4"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>季度回顾</a:t></a:r></a:p></p:txBody></p:sp>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="1" y="2"/><a:ext cx="3" cy="4"/></a:xfrm></p:spPr></p:sp>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="4" name="Accent"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="9" y="9"/><a:ext cx="1" cy="1"/></a:xfrm></p:spPr></p:sp>` +
        `</p:spTree></p:cSld></p:sld>`
    );
    const converted = convertLegacySlide(legacy);
    expect(converted.mapped).toEqual(['Title 1', 'Body 1']);
    expect(converted.kept).toEqual(['Accent']);
    const text = new TextDecoder().decode(converted.bytes);
    const title = text.match(/name="Title 1"[\s\S]*?<\/p:sp>/)?.[0] ?? '';
    expect(title).toContain('<p:ph type="title"/>');
    expect(title).not.toContain('<a:off');
    expect(text).toContain('季度回顾');
  });

  it('converts an absolute slide through the document command', () => {
    const opened = openDocument(createPresentation('旧稿'), host);
    const first = opened.model.slides[0]?.slideId;
    if (!first) throw new Error('missing slide');
    const added = applyCommands(
      opened,
      [
        {
          type: 'insertSlide',
          afterSlideId: first,
          clientRef: 'page',
          title: '季度回顾',
          theme: 'business',
          layout: 'bullets',
          bullets: ['经营情况']
        }
      ],
      host
    );
    const legacy = openDocument(added.output, host);
    const converted = applyCommands(legacy, [{ type: 'convertLegacy' }], host);
    expect(converted.allocatedIds['mapped']).toContain('Title 1');
    expect(converted.allocatedIds['mapped']).toContain('Body 2');
    const next = openDocument(converted.output, host);
    const xml = new TextDecoder().decode(next.parts.get(next.model.slides[1]!.partName)!);
    expect(xml).toContain('<p:ph type="title"/>');
    expect(xml).toContain('<p:ph type="body" idx="2"/>');
    expect(xml).toContain('季度回顾');
    expect(xml).toContain('经营情况');
    expect(next.model.slides[1]?.elements.find((item) => item.name === 'Title 1')?.text).toBe(
      '季度回顾'
    );
  });

  it('keeps layout geometry when a color variant replaces the palette', () => {
    const legacies = Object.values(OFFICE_THEME_VARIANTS).flatMap((list) =>
      list.flatMap((item) => (item.legacy ? [item.legacy] : []))
    );
    expect(new Set(legacies)).toEqual(new Set(Object.keys(DECK_THEMES)));
    for (const list of Object.values(OFFICE_THEME_VARIANTS)) {
      expect(list.length).toBeGreaterThanOrEqual(2);
      expect(list.length).toBeLessThanOrEqual(4);
    }
    const colors = themeVariantColors('briefing', 'finance');
    const bytes = deckFromTheme(
      recolorOfficeTheme(officeThemePackage('briefing'), colors!),
      '标题'
    );
    expect(titleBox(bytes).yEmu).toBe(
      titleBox(deckFromTheme(officeThemePackage('briefing'), '标题')).yEmu
    );
    const xml = new TextDecoder().decode(bytes);
    expect(xml).toContain('2F9E44');
    expect(xml).not.toContain('8C3A2F');
  });

  it('builds a structural deck for a retired recolor name', () => {
    const created = pptxEngine.create('封面', 'business');
    const title = titleBox(created.document);
    expect(title.yEmu).toBe(titleBox(deckFromTheme(officeThemePackage('briefing'), '封面')).yEmu);
    expect(title.text).toBe('封面');
    expect(title.transformEditable).toBe(false);
    expect(new TextDecoder().decode(created.document)).toContain('396FC5');
  });

  it('paints brand colors and fonts onto Word and Excel themes', () => {
    const part = (bytes: Uint8Array, name: string) => {
      const entry = parseZip(bytes).entries.find((item) => item.name === name);
      if (!entry) throw new Error(`missing ${name}`);
      return new TextDecoder().decode(readPartBytes(entry, host));
    };
    const word = docxEngine.create('周报', 'briefing').document;
    const styles = paintBrandFontNames(
      paintBrandDocxStyles(part(word, 'word/styles.xml'), { accent: '112233', ink: '445566' }),
      { eastAsia: 'Noto Sans CJK SC' }
    );
    const header = paintBrandDocxChrome(part(word, 'word/header1.xml'), '112233');
    expect(styles).toContain('w:val="112233"');
    expect(styles).toContain('w:val="445566"');
    expect(styles).toContain('Noto Sans CJK SC');
    const faces = paintBrandFontNames(
      '<a:ea typeface="PingFang SC"/><a:font script="Hans" typeface="Microsoft YaHei"/><a:font script="Hant" typeface="PingFang TC"/>',
      { eastAsia: 'Noto Sans CJK SC' }
    );
    expect(faces).toBe(
      '<a:ea typeface="Noto Sans CJK SC"/><a:font script="Hans" typeface="Noto Sans CJK SC"/><a:font script="Hant" typeface="Noto Sans CJK SC"/>'
    );
    expect(styles).not.toContain('8C3A2F');
    expect(header).toContain('112233');
    expect(header).not.toContain('8C3A2F');
    const sheet = paintBrandXlsxStyles(
      part(xlsxEngine.create('汇总', 'briefing').document, 'xl/styles.xml'),
      {
        accent: '112233'
      }
    );
    expect(sheet).toContain('FF112233');
    expect(sheet).not.toContain('FF8C3A2F');
  });

  it('numbers List Number paragraphs from the theme style', () => {
    const created = docxEngine.create('周报', 'briefing');
    const written = docxEngine.compose(created.document, {
      kind: 'docx',
      title: '周报',
      replaceExisting: true,
      blocks: [
        { type: 'paragraph', style: 'ListNumber', text: '收入' },
        { type: 'paragraph', style: 'ListNumber', text: '成本' }
      ]
    });
    const blocks = written.metadata['blocks'] as Array<{
      text: string;
      list?: { label: string };
    }>;
    expect(blocks.filter((block) => block.text === '收入' || block.text === '成本')).toEqual([
      expect.objectContaining({ text: '收入', list: expect.objectContaining({ label: '1.' }) }),
      expect.objectContaining({ text: '成本', list: expect.objectContaining({ label: '2.' }) })
    ]);
  });

  it('creates Word and Excel documents from the shipped style files', () => {
    const word = new TextDecoder().decode(docxEngine.create('周报', 'briefing').document);
    expect(word).toContain('PingFang SC');
    expect(word).toContain('w:eastAsiaTheme="minorEastAsia"');
    expect(word).toContain('script="Hans" typeface="Microsoft YaHei"');
    expect(word).toContain('script="Hant" typeface="PingFang TC"');
    expect(word).toContain('word/theme/theme1.xml');
    expect(word).toContain('8C3A2F');
    expect(word).toContain('w:titlePg');
    expect(word).toContain('rIdThemeHeader');
    expect(word).toContain('w:type="even"');
    expect(word).toContain('w:jc w:val="left"');
    expect(word).toContain('footer3.xml');
    expect(word).toContain('w:footerReference w:type="even"');
    expect(word).toContain('w:footerReference w:type="first"');
    expect(word).toContain('w:evenAndOddHeaders');
    expect(word).toContain('商务汇报');
    expect(word).toContain('w:pStyle w:val="Title"');
    expect(word).toContain('>周报</w:t>');
    expect(word).toContain('w:pStyle w:val="Subtitle"');
    expect(word).toContain('numbering.xml');
    expect(word).toContain('w:numId w:val="1"');
    expect(word).toContain('w:top="3600"');
    expect(word).toContain('w:col w:w="8306"');
    const finance = new TextDecoder().decode(
      docxEngine.create('周报', 'briefing', 'finance').document
    );
    expect(finance).toContain('2F9E44');
    expect(finance).toContain('1F3325');
    expect(finance).not.toContain('8C3A2F');
    expect(finance).not.toContain('1C2834');
    const sheet = new TextDecoder().decode(xlsxEngine.create('汇总', 'briefing').document);
    expect(sheet).toContain('patternType="gray125"');
    expect(sheet).toContain('fillId="2"');
    expect(sheet).toContain('FF8C3A2F');
    expect(sheet).toContain('cellStyle name="Header"');
    expect(sheet).toContain('cellStyle name="Total"');
    expect(sheet).toContain('cellStyle name="数字"');
    expect(sheet).toContain('cellStyle name="百分比"');
    expect(sheet).toContain('cellStyle name="日期"');
    expect(sheet).toContain('numFmtId="10"');
    expect(sheet).toContain('formatCode="yyyy-mm-dd"');
    expect(sheet).toContain('s="1"');
    expect(sheet).toContain('tableStyle name="ThemeTable"');
    expect(sheet).toContain('<a:accent1><a:srgbClr val="8C3A2F"/>');
    expect(sheet).toContain('scheme val="minor"');
    expect(sheet).toContain('script="Hans" typeface="Microsoft YaHei"');
    expect(sheet).toContain('s="1"');
    const styled = xlsxEngine.apply(xlsxEngine.create('汇总', 'briefing').document, [
      { type: 'setRangeStyle', sheetId: 's1', range: 'A1:B1', style: { styleName: 'Header' } },
      { type: 'setCellStyle', sheetId: 's1', cell: 'A2', styleName: 'Total' },
      { type: 'setCellStyle', sheetId: 's1', cell: 'B2', styleName: '数字' }
    ]);
    const worksheet = parseZip(styled.document).entries.find(
      (entry) => entry.name === 'xl/worksheets/sheet1.xml'
    );
    if (!worksheet) throw new Error('missing worksheet');
    const grid = new TextDecoder().decode(readPartBytes(worksheet, host));
    expect(grid).toContain('<c r="B1" s="1"/>');
    expect(grid).toContain('<c r="A2" s="3"/>');
    expect(grid).toContain('<c r="B2" s="4"/>');
    expect(() =>
      xlsxEngine.apply(styled.document, [
        { type: 'setCellStyle', sheetId: 's1', cell: 'A3', styleName: 'Header', bold: true }
      ])
    ).toThrow(/样式名不能和其它样式项一起写/);
    expect(() =>
      xlsxEngine.apply(xlsxEngine.create('汇总').document, [
        { type: 'setCellStyle', sheetId: 's1', cell: 'A1', styleName: 'Header' }
      ])
    ).toThrow(/样式 Header 不在这份工作簿里/);
    const financeSheet = new TextDecoder().decode(
      xlsxEngine.create('汇总', 'briefing', 'finance').document
    );
    expect(financeSheet).toContain('<a:accent1><a:srgbClr val="2F9E44"/>');
    expect(financeSheet).not.toContain('8C3A2F');
  });

  it('gives each shipped theme its own title and body size', () => {
    const layout = (id: string, name: string) => {
      const bytes = readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/themes/${id}.pptx`,
          import.meta.url
        )
      );
      for (const entry of parseZip(bytes).entries) {
        if (!entry.name.startsWith('ppt/slideLayouts/slideLayout')) continue;
        const xml = new TextDecoder().decode(readPartBytes(entry, host));
        if (xml.includes(`name="${name}"`)) return xml;
      }
      throw new Error(`missing ${id} ${name}`);
    };
    const size = (xml: string, type: string) => {
      const at = xml.indexOf(`type="${type}"`);
      const found = xml.slice(at, at + 900).match(/sz="(\d+)"/);
      if (at < 0 || !found) throw new Error(`missing ${type} size`);
      return found[1];
    };
    expect(size(layout('briefing', 'cover'), 'title')).toBe('3200');
    expect(size(layout('briefing', 'bullets'), 'body')).toBe('1800');
    expect(size(layout('launch', 'cover'), 'title')).toBe('3400');
    expect(size(layout('launch', 'bullets'), 'body')).toBe('1600');
    expect(size(layout('defense', 'cover'), 'title')).toBe('2800');
    expect(size(layout('civic', 'cover'), 'title')).toBe('3000');
    expect(size(layout('civic', 'bullets'), 'body')).toBe('2000');
    expect(size(layout('studio', 'cover'), 'title')).toBe('3500');
    expect(size(layout('plain', 'cover'), 'title')).toBe('2400');
    expect(size(layout('plain', 'bullets'), 'body')).toBe('1600');
    const deck = deckFromTheme(
      readFileSync(
        new URL(
          '../../packages/plugins/src/modules/office/kernel/themes/launch.pptx',
          import.meta.url
        )
      ),
      '发布'
    );
    const slideEntry = parseZip(deck).entries.find(
      (entry) => entry.name === 'ppt/slides/slide1.xml'
    );
    if (!slideEntry) throw new Error('missing slide');
    const slide = new TextDecoder().decode(readPartBytes(slideEntry, host));
    expect(slide).toContain('sz="3400"');
    expect(slide).not.toContain('sz="3200"');
  });

  it('adopts the new theme type size when rearranging', () => {
    const source = presentationWithSlide('briefing', 'bullets', {
      title: '季度回顾',
      bodies: ['经营情况']
    });
    const moved = rearrangeTheme(source, 'launch', host);
    const entry = parseZip(moved.bytes).entries.find(
      (item) => item.name === 'ppt/slides/slide1.xml'
    );
    if (!entry) throw new Error('missing slide');
    const slide = new TextDecoder().decode(readPartBytes(entry, host));
    expect(slide).toContain('季度回顾');
    expect(slide).toContain('经营情况');
    expect(slide).toContain('sz="3400"');
    expect(slide).toContain('sz="1600"');
    expect(slide).not.toContain('sz="3200"');
    expect(slide).not.toContain('sz="1800"');
    expect(moved.unmatched).toEqual([]);
  });

  it('keeps the same words without overflow after every theme change', () => {
    for (const layout of THEME_LAYOUTS) {
      const bodyCount = Math.min(
        ...OFFICE_THEME_IDS.map((id) => OFFICE_THEMES[id].layouts[layout].bodies.length)
      );
      const content = {
        title: '季度回顾',
        ...(layout === 'swimlane'
          ? { bodies: ['员工\n提交报表', '主管\n审核报表'] }
          : bodyCount > 0
            ? { bodies: ['经营情况', '下周安排'].slice(0, bodyCount) }
            : {})
      };
      const source = presentationWithSlide('briefing', layout, content);
      for (const theme of OFFICE_THEME_IDS) {
        const bytes = theme === 'briefing' ? source : rearrangeTheme(source, theme, host).bytes;
        const slide = openDocument(bytes, host).model.slides[0];
        const texts = (slide?.elements ?? []).map((element) => element.text).join('\n');
        expect(texts, `${layout} ${theme}`).toContain(content.title);
        for (const body of content.bodies ?? [])
          for (const paragraph of body.split('\n'))
            expect(texts, `${layout} ${theme}`).toContain(paragraph);
        for (const element of slide?.elements ?? []) {
          if (!element.text) continue;
          const fit = textOccupancy(element, [
            { text: element.text, fontSizePt: ((element.fontSize ?? 24) * 3) / 4 }
          ]);
          expect(fit.estimatedMaxLines, `${layout} ${theme} ${element.name}`).toBeGreaterThan(0);
          expect(fit.estimatedLines, `${layout} ${theme} ${element.name}`).toBeLessThanOrEqual(
            fit.estimatedMaxLines
          );
        }
      }
    }
  });
});

it('keeps Word headings and spreadsheet header/total text readable on their actual surfaces for every palette', () => {
  const contrast = (a: string, b: string) => {
    const light = (hex: string) =>
      [0, 2, 4]
        .map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
    return (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
  };
  const xml = (bytes: Uint8Array, part: string) =>
    new TextDecoder().decode(
      readPartBytes(
        parseZip(bytes).entries.find((entry) => entry.name === part)!,
        host
      )
    );
  for (const id of OFFICE_THEME_IDS)
    for (const variant of OFFICE_THEME_VARIANTS[id]) {
      const word = xml(docxEngine.create('可读性', id, variant.id).document, 'word/styles.xml');
      for (const style of ['Title', 'Subtitle', 'Heading1', 'Heading3', 'Caption']) {
        const color = new RegExp(
          `<w:style[^>]*w:styleId="${style}"[\\s\\S]*?<w:color w:val="([A-Fa-f0-9]{6})"`
        ).exec(word)?.[1];
        expect(color, `${id}/${variant.id}/${style}`).toBeDefined();
        expect(contrast(color!, 'FFFFFF'), `${id}/${variant.id}/${style}`).toBeGreaterThanOrEqual(
          4.5
        );
      }
      const sheet = xml(xlsxEngine.create('可读性', id, variant.id).document, 'xl/styles.xml');
      const fonts = [...sheet.matchAll(/<font>([\s\S]*?)<\/font>/g)].map(
        (m) => /<color rgb="FF([A-Fa-f0-9]{6})"/.exec(m[1]!)?.[1] ?? '000000'
      );
      const fills = [...sheet.matchAll(/<fill>([\s\S]*?)<\/fill>/g)].map(
        (m) => /<fgColor rgb="FF([A-Fa-f0-9]{6})"/.exec(m[1]!)?.[1] ?? 'FFFFFF'
      );
      const cellXfs = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(sheet)![1]!;
      for (const match of cellXfs.matchAll(/<xf\b[^>]*fontId="(\d+)"[^>]*fillId="(\d+)"/g)) {
        expect(
          contrast(fonts[Number(match[1])]!, fills[Number(match[2])]!),
          `${id}/${variant.id} cell font ${match[1]} fill ${match[2]}`
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
});
