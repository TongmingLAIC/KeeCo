import { expect, test } from 'vitest';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { composeDeck } from '../../packages/plugins/src/modules/office/kernel/src/compose.js';
import {
  displayList,
  renderSvg
} from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { DECK_THEMES } from '../../packages/plugins/src/modules/office/kernel/src/templates.js';
import { testHost } from './host.js';

test('human text style / geometry / theme edits retain content and identity on export/reopen', () => {
  const opened = openDocument(createPresentation('人机共同编辑', 'training'), testHost);
  const title = opened.model.slides[0]!.elements[0]!;
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: title.elementId,
        textColor: '#123456',
        fillColor: '#EAF1EA',
        fontSizePt: 30,
        bold: false,
        italic: true,
        align: 'center'
      },
      {
        type: 'setTransform',
        elementId: title.elementId,
        xEmu: 100000,
        yEmu: 200000,
        cxEmu: 8000000,
        cyEmu: 1000000
      },
      { type: 'applyTheme', theme: 'report' }
    ],
    testHost
  );
  const reloaded = openDocument(candidate.output, testHost);
  const view = inspectDocument(reloaded).slides[0]!.elements[0]!;
  expect(view.elementId).toBe(title.elementId);
  expect(view.text).toBe(title.text);
  expect(view.textColor).toBe('#123456'); // custom colors must survive palette switching
  expect(view.fillColor).toBe('#' + DECK_THEMES.report.soft);
  expect(view.fontSizePt).toBe(30);
  expect(view.bold).toBe(false);
  expect(view.italic).toBe(true);
  expect(view.align).toBe('center');
  expect(view.xEmu).toBe(100000);
  expect(reloaded.model.slides[0]!.backgroundColor).toBe('#' + DECK_THEMES.report.ink);
  expect(candidate.certificate.f1).toBe('pass');
  expect(candidate.certificate.f2).toBe('pass');
  expect(candidate.certificate.f3).toBe('notRun');
  const svg = renderSvg(
    displayList(reloaded.model, reloaded.model.slides[0]!.slideId, reloaded.parts)
  );
  expect(svg).toMatch(/font-style="italic"/);
  const body = displayList(reloaded.model, reloaded.model.slides[0]!.slideId, reloaded.parts)
    .items[0]!;
  expect(body.paragraphs?.[0]?.align).toBe('center');
  // The browser centers the actual glyph widths around the shape's text area.
  const center =
    body.x + body.body!.insetL + (body.width - body.body!.insetL - body.body!.insetR) / 2;
  expect(svg).toMatch(new RegExp(`<text x="${center.toFixed(2)}"[^>]*text-anchor="middle"`));
});

test('applyTheme re-skins semantically: slides keep schemeClr references and follow the new theme colors and fonts', () => {
  const opened = openDocument(createPresentation('语义换肤', 'business'), testHost);
  const slidePart = opened.model.slides[0]!.partName;
  const slideBefore = opened.parts.get(slidePart)!;
  const nativeBefore = new TextDecoder().decode(slideBefore);
  expect(nativeBefore.includes('<a:schemeClr val="accent1"/>')).toBe(true); // native templates reference theme slots
  expect(nativeBefore.includes('srgbClr')).toBe(false); // native templates must not hard-code palette colors
  expect(nativeBefore.includes(DECK_THEMES.business.fonts.majorLatin)).toBe(true); // native templates use the theme font pair
  const candidate = applyCommands(opened, [{ type: 'applyTheme', theme: 'luxury' }], testHost);
  const reloaded = openDocument(candidate.output, testHost);
  const strip = (bytes: Uint8Array) =>
    new TextDecoder().decode(bytes).replace(/typeface="[^"]*"/g, 'typeface="@"');
  expect(strip(reloaded.parts.get(slidePart)!)).toBe(strip(slideBefore)); // semantic theme swaps keep geometry and schemeClr slots byte-identical
  const themeXml = new TextDecoder().decode(reloaded.parts.get('ppt/theme/theme1.xml')!);
  expect(themeXml.includes(DECK_THEMES.luxury.accent)).toBe(true); // theme part carries the target scheme
  expect(themeXml.includes(DECK_THEMES.luxury.fonts.majorLatin)).toBe(true); // theme part carries the target fonts
  const svg = renderSvg(
    displayList(reloaded.model, reloaded.model.slides[0]!.slideId, reloaded.parts)
  ).toLowerCase();
  expect(svg.includes(`#${DECK_THEMES.luxury.accent.toLowerCase()}`)).toBe(true); // rendered colors follow the new theme
  expect(svg.includes(DECK_THEMES.luxury.fonts.majorEa)).toBe(true); // rendered fonts follow the new theme
});

test('setElementStyle font reset with an empty string restores the theme font', () => {
  const opened = openDocument(createPresentation('字体重置'), testHost);
  const element = opened.model.slides[0]!.elements[0]!;
  const styled = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        fontLatin: 'Georgia',
        fontEa: '宋体'
      }
    ],
    testHost
  );
  const styledView = inspectDocument(openDocument(styled.output, testHost)).slides[0]!.elements[0]!;
  expect(styledView.fontLatin).toBe('Georgia');
  expect(styledView.fontEa).toBe('宋体');
  const reset = applyCommands(
    openDocument(styled.output, testHost),
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        fontLatin: '',
        fontEa: ''
      }
    ],
    testHost
  );
  const resetView = inspectDocument(openDocument(reset.output, testHost)).slides[0]!.elements[0]!;
  expect(resetView.fontLatin).toBeUndefined();
  expect(resetView.fontEa).toBeUndefined();
  expect(resetView.text).toBe(element.text);
  expect(reset.certificate.f2).toBe('pass');
});

test('PPT strikethrough toggles through OOXML, survives reopening and combines with underline', () => {
  const opened = openDocument(createPresentation('删除线持久化'), testHost);
  const element = opened.model.slides[0]!.elements[0]!;
  const struck = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, strike: true }],
    testHost
  );
  const reloaded = openDocument(struck.output, testHost);
  const view = inspectDocument(reloaded).slides[0]!.elements[0]!;
  expect(view.strike).toBe(true);
  expect(view.text).toBe(element.text);
  expect(struck.certificate.f2).toBe('pass');
  expect(
    renderSvg(displayList(reloaded.model, reloaded.model.slides[0]!.slideId, reloaded.parts))
  ).toContain('text-decoration="line-through"');

  const underlinedAndStruck = applyCommands(
    reloaded,
    [{ type: 'setElementStyle', elementId: element.elementId, underline: true, strike: true }],
    testHost
  );
  const combinedView = openDocument(underlinedAndStruck.output, testHost);
  const combinedSvg = renderSvg(
    displayList(combinedView.model, combinedView.model.slides[0]!.slideId, combinedView.parts)
  );
  expect(combinedSvg).toContain('data-office-decoration="underline"');
  expect(combinedSvg).toContain('data-underline="true"');
  expect(combinedSvg).toContain('text-decoration="line-through"');

  const cleared = applyCommands(
    combinedView,
    [{ type: 'setElementStyle', elementId: element.elementId, strike: false }],
    testHost
  );
  expect(
    inspectDocument(openDocument(cleared.output, testHost)).slides[0]!.elements[0]!.strike
  ).toBe(false);
  expect(cleared.certificate.f2).toBe('pass');
});

test('PPT superscript and subscript affect only a selected text range and preserve run formatting', () => {
  const opened = openDocument(createPresentation('上下标持久化'), testHost);
  const element = opened.model.slides[0]!.elements[0]!;
  const slideId = opened.model.slides[0]!.slideId;
  const selectedText = [...element.text].slice(1, 3).join('');
  const range = { startScalar: 1, endScalar: 3 };
  const command = (baseline: number) => ({
    type: 'setTextRangeStyle' as const,
    elementId: element.elementId,
    range,
    expectedText: selectedText,
    baseline
  });
  const initialDisplayRuns = displayList(opened.model, slideId, opened.parts).items[0]!
    .paragraphs![0]!.runs;
  const initialRun = initialDisplayRuns[0]!;

  const raised = applyCommands(opened, [command(30000)], testHost);
  const raisedDocument = openDocument(raised.output, testHost);
  const raisedView = inspectDocument(raisedDocument).slides[0]!.elements[0]!;
  const raisedRuns = raisedView.paragraphs[0]!.runs;
  const raisedDisplayRuns = displayList(raisedDocument.model, slideId, raisedDocument.parts)
    .items[0]!.paragraphs![0]!.runs;
  const raisedRun = raisedDisplayRuns.find((run) => run.text === selectedText)!;
  expect(raisedView.text).toBe(element.text);
  expect(raisedRuns.filter((run) => run.baseline === 30000)).toEqual([
    { startScalar: 1, endScalar: 3, baseline: 30000 }
  ]);
  expect(
    raisedDocument.model.slides[0]!.elements[0]!.paragraphs[0]!.runs.filter(
      (run) => run.baseline === 30000
    ).map((run) => run.text)
  ).toEqual([selectedText]);
  expect(
    raisedRuns
      .filter((run) => run.baseline === 30000)
      .every((run) => run.startScalar >= range.startScalar && run.endScalar <= range.endScalar)
  ).toBe(true);
  expect(raisedRun.baseline).toBe(30000);
  expect(raisedRun.fontSizePt).toBeCloseTo(initialRun.fontSizePt * 0.65, 4);
  expect(renderSvg(displayList(raisedDocument.model, slideId, raisedDocument.parts))).toContain(
    'baseline-shift="30%"'
  );
  expect(raised.certificate.f2).toBe('pass');
  const undone = openDocument(
    applyCommands(raisedDocument, raised.inverse, testHost).output,
    testHost
  );
  const undoneRuns = undone.model.slides[0]!.elements[0]!.paragraphs[0]!.runs;
  expect(undoneRuns.map((run) => run.text).join('')).toBe(element.text);
  expect(undoneRuns.every((run) => !run.baseline || run.baseline === 0)).toBe(true);

  const lowered = applyCommands(raisedDocument, [command(-25000)], testHost);
  const loweredDocument = openDocument(lowered.output, testHost);
  const loweredView = inspectDocument(loweredDocument).slides[0]!.elements[0]!;
  const loweredRun = displayList(
    loweredDocument.model,
    slideId,
    loweredDocument.parts
  ).items[0]!.paragraphs![0]!.runs.find((run) => run.text === selectedText)!;
  expect(loweredView.paragraphs[0]!.runs.find((run) => run.startScalar === 1)?.baseline).toBe(
    -25000
  );
  expect(loweredRun.baseline).toBe(-25000);
  expect(loweredRun.fontSizePt).toBeCloseTo(initialRun.fontSizePt * 0.65, 4);
  expect(renderSvg(displayList(loweredDocument.model, slideId, loweredDocument.parts))).toContain(
    'baseline-shift="-25%"'
  );
  expect(lowered.certificate.f2).toBe('pass');

  const reset = applyCommands(loweredDocument, [command(0)], testHost);
  const resetDocument = openDocument(reset.output, testHost);
  expect(
    inspectDocument(resetDocument).slides[0]!.elements[0]!.paragraphs[0]!.runs.find(
      (run) => run.startScalar === 1
    )?.baseline
  ).toBe(0);
  expect(renderSvg(displayList(resetDocument.model, slideId, resetDocument.parts))).not.toContain(
    'baseline-shift='
  );
  expect(reset.certificate.f2).toBe('pass');
});

test('PPT baseline formatting isolates the first repeated digit in a text run', () => {
  const text = '输6666入文字';
  const opened = openDocument(createPresentation(text), testHost);
  const element = opened.model.slides[0]!.elements.find((item) => item.text === text)!;
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'setTextRangeStyle',
        elementId: element.elementId,
        range: { startScalar: 1, endScalar: 2 },
        expectedText: '6',
        baseline: 30000
      }
    ],
    testHost
  );
  const updated = openDocument(candidate.output, testHost);
  const runs = updated.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!.paragraphs[0]!.runs;
  expect(
    runs.filter((run) => run.baseline === 30000).map((run) => [run.text, run.startScalar])
  ).toEqual([['6', 1]]);
  expect(runs.map((run) => run.text).join('')).toBe(text);
  const svg = renderSvg(
    displayList(updated.model, updated.model.slides[0]!.slideId, updated.parts)
  );
  expect(svg.match(/baseline-shift="30%"/g)).toHaveLength(1);
  expect(svg).toMatch(/<tspan[^>]*baseline-shift="30%"[^>]*>6<\/tspan>/);
});

test('a native text box can be inserted, styled via alias, reopened and removed without replacing the slide', () => {
  const opened = openDocument(createPresentation('不变的封面'), testHost);
  const slide = opened.model.slides[0]!;
  const created = applyCommands(
    opened,
    [
      {
        type: 'insertTextBox',
        slideId: slide.slideId,
        clientRef: 'human',
        text: '第一行\n😀 第二行 & <文本>',
        xEmu: 300000,
        yEmu: 300000,
        cxEmu: 2000000,
        cyEmu: 900000
      },
      {
        type: 'setElementStyle',
        elementId: 'human',
        fontSizePt: 18,
        bold: true,
        align: 'right'
      }
    ],
    testHost
  );
  const next = openDocument(created.output, testHost);
  expect(next.model.slides[0]!.elements.at(-1)!.text).toBe('第一行\n😀 第二行 & <文本>');
  const removed = applyCommands(
    next,
    [{ type: 'deleteElement', elementId: created.allocatedIds.human! }],
    testHost
  );
  expect(removed.model.slides.map((s) => s.elements.map((e) => [e.elementId, e.text]))).toEqual(
    opened.model.slides.map((s) => s.elements.map((e) => [e.elementId, e.text]))
  );
});

test('a vertical text box writes bodyPr@vert, reads back its direction and renders rotated', () => {
  const opened = openDocument(createPresentation('竖排'), testHost);
  const slide = opened.model.slides[0]!;
  const created = applyCommands(
    opened,
    [
      {
        type: 'insertTextBox',
        slideId: slide.slideId,
        clientRef: 'vertical',
        text: '竖排文字',
        xEmu: 300000,
        yEmu: 300000,
        cxEmu: 2000000,
        cyEmu: 900000,
        direction: 'vert'
      }
    ],
    testHost
  );
  const next = openDocument(created.output, testHost);
  const element = next.model.slides[0]!.elements.at(-1)!;
  expect(element.text).toBe('竖排文字');
  expect(element.textDirection).toBe('vert');
  const part = new TextDecoder().decode(next.parts.get(slide.partName)!);
  expect(part).toContain('vert="vert"');
  const svg = renderSvg(displayList(next.model, next.model.slides[0]!.slideId, next.parts));
  expect(svg).toContain('rotate(90)');
  expect(svg).toContain('竖排文字');
});

test('invalid style batches fail without changing the source', () => {
  const opened = openDocument(createPresentation('原件'), testHost);
  const elementId = opened.model.slides[0]!.elements[0]!.elementId;
  for (const command of [
    { type: 'setElementStyle', elementId },
    { type: 'setElementStyle', elementId, bold: 'yes' },
    {
      type: 'setTextRangeStyle',
      elementId,
      range: { startScalar: 0, endScalar: 1 },
      expectedText: '原',
      baseline: 100001
    },
    {
      type: 'setElementStyle',
      elementId,
      fillColor: 'url(https://example.com)'
    },
    { type: 'applyTheme' }
  ])
    expect(() => applyCommands(opened, [command] as never, testHost)).toThrow();
  expect(inspectDocument(opened).slides[0]!.elements[0]!.text).toBe('原件');
});

test('setThemeColors customizes brand colors on the CURRENT theme and stacked overrides accumulate', () => {
  const opened = openDocument(createPresentation('品牌色', 'business'), testHost);
  const first = applyCommands(
    opened,
    [
      {
        type: 'setThemeColors',
        colors: { accent: '#FF5A00', soft: '#FFF1E5' }
      }
    ],
    testHost
  );
  const reloaded = openDocument(first.output, testHost);
  const themeXml = new TextDecoder().decode(reloaded.parts.get('ppt/theme/theme1.xml')!);
  expect(themeXml.toUpperCase().includes('FF5A00')).toBe(true); // theme part carries the custom accent
  expect(themeXml.includes(DECK_THEMES.business.ink)).toBe(true); // omitted slots keep the current theme
  // Stacked override must not reset the first customization.
  const second = applyCommands(
    reloaded,
    [{ type: 'setThemeColors', colors: { muted: '#7A2800' } }],
    testHost
  );
  const stacked = new TextDecoder().decode(
    openDocument(second.output, testHost).parts.get('ppt/theme/theme1.xml')!
  );
  expect(stacked.toUpperCase().includes('FF5A00')).toBe(true); // prior accent survives a later override
  expect(stacked.toUpperCase().includes('7A2800')).toBe(true); // new muted applies
  const effective = inspectDocument(openDocument(second.output, testHost)).theme;
  expect(effective.accent).toBe('FF5A00'); // inspect reports the saved custom accent
  expect(effective.muted).toBe('7A2800'); // inspect reports the saved custom muted color
  expect(effective.label).toBe('自定义主题');
});

test('setThemeFonts applies role-exact deck fonts and keeps explicit run fonts', () => {
  const opened = openDocument(createPresentation('品牌字体', 'business'), testHost);
  const title = opened.model.slides[0]!.elements[0]!;
  const styled = applyCommands(
    opened,
    [
      { type: 'setElementStyle', elementId: title.elementId, fontEa: '仿宋' },
      {
        type: 'insertSlide',
        clientRef: 's2',
        title: '要点页',
        layout: 'bullets',
        bullets: ['正文要点']
      },
      {
        type: 'setThemeFonts',
        majorEa: '黑体',
        minorEa: '楷体',
        majorLatin: 'Georgia'
      }
    ],
    testHost
  );
  const reloaded = openDocument(styled.output, testHost);
  const coverXml = new TextDecoder().decode(
    reloaded.parts.get(reloaded.model.slides[0]!.partName)!
  );
  expect(coverXml.includes('仿宋')).toBe(true); // explicit per-run fonts are retained over the theme font
  const bodySlide = reloaded.model.slides.find((slide) =>
    slide.elements.some((element) => element.text.includes('正文要点'))
  )!;
  const bodyXml = new TextDecoder().decode(reloaded.parts.get(bodySlide.partName)!);
  expect(bodyXml.includes('黑体')).toBe(true); // headings follow the new major EA font
  expect(bodyXml.includes('楷体')).toBe(true); // body runs follow the new minor EA font
  const themeXml = new TextDecoder().decode(reloaded.parts.get('ppt/theme/theme1.xml')!);
  expect(themeXml.includes('Georgia')).toBe(true); // theme part carries the new major latin font
  expect(themeXml.includes('楷体')).toBe(true); // theme part carries the new minor EA font
  expect(themeXml.includes('script="Hans" typeface="黑体"')).toBe(true);
  expect(themeXml.includes('script="Hans" typeface="楷体"')).toBe(true);
  expect(inspectDocument(reloaded).theme.fonts.majorLatin).toBe('Georgia');
  expect(inspectDocument(reloaded).theme.fonts.minorEa).toBe('楷体');
});

test('setMasterBackground reskins the inherited deck background; inherit restores the theme default', () => {
  const opened = openDocument(createPresentation('母版背景', 'business'), testHost);
  const bullets = applyCommands(
    opened,
    composeDeck({
      title: '内容',
      theme: 'business',
      designMode: 'newTheme',
      slides: [{ clientRef: 'b', title: '要点', layout: 'bullets', bullets: ['一点'] }]
    }),
    testHost
  );
  const withDeck = openDocument(bullets.output, testHost);
  const bodySlide = withDeck.model.slides[1]!;
  const slideXml = new TextDecoder().decode(withDeck.parts.get(bodySlide.partName)!);
  expect(slideXml.includes('<p:bg>')).toBe(false); // non-cover slides inherit the master background
  expect(bodySlide.backgroundColor).toBe('#' + DECK_THEMES.business.paper); // inspect resolves the master background
  const painted = applyCommands(
    withDeck,
    [{ type: 'setMasterBackground', color: '#F4F1EA' }],
    testHost
  );
  const paintedDoc = openDocument(painted.output, testHost);
  expect(paintedDoc.model.slides[1]!.backgroundColor).toBe('#F4F1EA'); // master background follows the override
  expect(inspectDocument(paintedDoc).masterBackground).toBe('#F4F1EA');
  const coverSvg = renderSvg(
    displayList(paintedDoc.model, paintedDoc.model.slides[0]!.slideId, paintedDoc.parts)
  );
  expect(coverSvg.toLowerCase().includes('#' + DECK_THEMES.business.ink.toLowerCase())).toBe(true); // cover keeps its own dark background
  const restored = applyCommands(
    paintedDoc,
    [{ type: 'setMasterBackground', color: 'inherit' }],
    testHost
  );
  expect(openDocument(restored.output, testHost).model.slides[1]!.backgroundColor).toBe(
    '#' + DECK_THEMES.business.paper
  ); // inherit restores the theme default
  expect(painted.certificate.f2).toBe('pass');
});

test('setSlideSize rewrites the deck page size without moving any element', () => {
  const opened = openDocument(createPresentation('比例', 'business'), testHost);
  const before = inspectDocument(opened);
  const wide = applyCommands(opened, [{ type: 'setSlideSize', size: 'widescreen' }], testHost);
  const wideDoc = openDocument(wide.output, testHost);
  expect(inspectDocument(wideDoc).pageWidthEmu).toBe(12_192_000);
  expect(inspectDocument(wideDoc).pageHeightEmu).toBe(6_858_000);
  const presentationXml = new TextDecoder().decode(wideDoc.parts.get('ppt/presentation.xml')!);
  expect(presentationXml).toContain('<p:sldSz cx="12192000" cy="6858000"/>');
  // Only the page size changes: every element keeps its identity, text and EMU.
  const geometry = (view: typeof before) =>
    view.slides.map((slide) =>
      slide.elements.map((el) => [el.elementId, el.text, el.xEmu, el.yEmu, el.cxEmu, el.cyEmu])
    );
  expect(geometry(inspectDocument(wideDoc))).toEqual(geometry(before));
  expect(wide.certificate.f2).toBe('pass');
  const standard = applyCommands(wideDoc, [{ type: 'setSlideSize', size: 'standard' }], testHost);
  const standardDoc = openDocument(standard.output, testHost);
  expect(inspectDocument(standardDoc).pageWidthEmu).toBe(9_144_000);
  expect(inspectDocument(standardDoc).pageHeightEmu).toBe(6_858_000);
  expect(new TextDecoder().decode(standardDoc.parts.get('ppt/presentation.xml')!)).toContain(
    '<p:sldSz cx="9144000" cy="6858000"/>'
  );
});

test('setSlideSize rejects unknown presets and leaves the deck unchanged', () => {
  const opened = openDocument(createPresentation('比例校验', 'business'), testHost);
  for (const command of [
    { type: 'setSlideSize', size: 'a4' },
    { type: 'setSlideSize', size: '' },
    { type: 'setSlideSize' }
  ])
    expect(() => applyCommands(opened, [command] as never, testHost)).toThrow();
  expect(inspectDocument(opened).pageWidthEmu).toBe(9_144_000);
});

test('setElementOrder restacks a shape inside the slide without touching content', () => {
  const opened = openDocument(createPresentation('层次', 'business'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  const added = applyCommands(
    opened,
    [
      {
        type: 'insertTextBox',
        slideId,
        clientRef: 'box',
        text: '图层',
        xEmu: 200_000,
        yEmu: 200_000,
        cxEmu: 2_000_000,
        cyEmu: 800_000
      }
    ],
    testHost
  );
  const withBox = openDocument(added.output, testHost);
  const boxId = added.allocatedIds['box']!;
  const zOrder = (doc: typeof withBox) =>
    doc.model.slides[0]!.elements.filter((el) => !el.parentId).map((el) => el.elementId);
  expect(zOrder(withBox).at(-1)).toBe(boxId); // appended on top
  const bringToBack = applyCommands(
    withBox,
    [{ type: 'setElementOrder', elementId: boxId, order: 'back' }],
    testHost
  );
  const backed = openDocument(bringToBack.output, testHost);
  expect(zOrder(backed)[0]).toBe(boxId);
  expect(bringToBack.certificate.f2).toBe('pass');
  // One step forward moves it up a single slot.
  const forward = applyCommands(
    backed,
    [{ type: 'setElementOrder', elementId: boxId, order: 'forward' }],
    testHost
  );
  expect(zOrder(openDocument(forward.output, testHost))[1]).toBe(boxId);
  // Text and geometry never move with z-order.
  const box = (doc: typeof withBox) =>
    doc.model.slides[0]!.elements.find((el) => el.elementId === boxId)!;
  expect([box(backed).text, box(backed).xEmu, box(backed).cxEmu]).toEqual([
    '图层',
    200_000,
    2_000_000
  ]);
  // The XML itself now lists the box before the original title shape.
  const slideXml = new TextDecoder().decode(backed.parts.get(withBox.model.slides[0]!.partName)!);
  expect(slideXml.indexOf('name="图层"')).toBeLessThan(slideXml.indexOf('name="Title 1"'));
});

test('setElementOrder rejects unknown orders and unknown elements', () => {
  const opened = openDocument(createPresentation('层次校验', 'business'), testHost);
  const elementId = opened.model.slides[0]!.elements[0]!.elementId;
  for (const command of [
    { type: 'setElementOrder', elementId, order: 'sideways' },
    { type: 'setElementOrder', elementId },
    { type: 'setElementOrder', order: 'front' },
    { type: 'setElementOrder', elementId: 'missing', order: 'front' }
  ])
    expect(() => applyCommands(opened, [command] as never, testHost)).toThrow();
});

test('theme authoring commands reject invalid input without touching the document', () => {
  const opened = openDocument(createPresentation('校验', 'business'), testHost);
  for (const command of [
    { type: 'setThemeColors', colors: {} },
    { type: 'setThemeColors', colors: { accent: 'red' } },
    { type: 'setThemeColors', colors: { bogus: '#123456' } },
    { type: 'setThemeFonts' },
    { type: 'setThemeFonts', majorEa: '黑"; bad' },
    { type: 'setMasterBackground', color: 'blue' },
    { type: 'setMasterBackground' }
  ])
    expect(() => applyCommands(opened, [command] as never, testHost)).toThrow();
  expect(inspectDocument(opened).slides[0]!.elements[0]!.text).toBe('校验');
});

test('inserting a blank slide keeps a compact title placeholder', () => {
  const opened = openDocument(createPresentation('封面'), testHost);
  const inserted = applyCommands(
    opened,
    [{ type: 'insertSlide', clientRef: 'blank', title: '' }],
    testHost
  );
  const reloaded = openDocument(inserted.output, testHost);
  const blank = reloaded.model.slides.at(-1)!;
  const xml = new TextDecoder().decode(reloaded.parts.get(blank.partName)!);
  expect(xml).toContain('cy="914400"');
  expect(blank.elements.every((element) => !element.text)).toBe(true);
  const rels = new TextDecoder().decode(
    reloaded.parts.get(blank.partName.replace(/^ppt\/slides\//, 'ppt/slides/_rels/') + '.rels')!
  );
  expect(rels).toContain('../slideLayouts/slideLayout1.xml');
});

test('creating a presentation without a theme keeps the default cover title height', () => {
  const opened = openDocument(createPresentation('封面'), testHost);
  const cover = opened.model.slides[0]!;
  expect(cover.elements[0]!.cyEmu).toBe(1470025);
  const xml = new TextDecoder().decode(opened.parts.get(cover.partName)!);
  expect(xml).toContain('cy="1470025"');
});
