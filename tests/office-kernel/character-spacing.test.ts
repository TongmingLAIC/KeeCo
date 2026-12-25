import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { displayList, renderSvg } from '../../packages/office-kernel/src/render.js';
import {
  layoutText,
  restoreFontMetrics,
  wrapParagraph,
  type DisplayParagraph
} from '../../packages/office-kernel/src/text.js';
import { textOccupancy } from '../../packages/office-kernel/src/model.js';
import { pptTextCommands } from '../../packages/plugins/src/modules/office/client/officeTextEdit.js';
import { draftParagraphs } from '../../packages/plugins/src/modules/office/client/officePptTextLayout.js';
import { validateCommands } from '../../packages/office-kernel/src/validate-command.js';
import type { DocumentCommand } from '../../packages/office-kernel/src/protocol.js';
import type { OfficeElement } from '../../src/client/shared/api/types/office.js';
import { parseXml, elementsByNs, attr, NS } from '../../packages/office-kernel/src/xml.js';
import { capture, testHost } from './host.js';
import { zipFromParts } from '../../packages/office-kernel/src/zip.js';

test.each([-3, -1.5, 0, 1.5, 3, 2.345])(
  'persists character spacing %s pt to all runs and paragraph defaults without changing other styles',
  (characterSpacingPt) => {
    const original = openDocument(createPresentation('AB😀中文'), testHost);
    const element = original.model.slides[0]!.elements[0]!;
    const initial = applyCommands(
      original,
      [
        {
          type: 'setTransform',
          elementId: element.elementId,
          xEmu: 100000,
          yEmu: 100000,
          cxEmu: 8000000,
          cyEmu: 6000000
        },
        {
          type: 'setTextRangeStyle',
          elementId: element.elementId,
          range: { startScalar: 1, endScalar: 3 },
          expectedText: 'B😀',
          underline: true,
          baseline: 30000,
          textColor: '#ff0000'
        }
      ],
      testHost
    );
    const source = openDocument(initial.output, testHost);
    const before = source.model.slides[0]!.elements[0]!;
    const result = applyCommands(
      source,
      [{ type: 'setElementStyle', elementId: element.elementId, characterSpacingPt }],
      testHost
    );
    const reopened = openDocument(result.output, testHost);
    const after = reopened.model.slides[0]!.elements[0]!;
    const rounded = Math.round(characterSpacingPt * 100) / 100;
    expect(result.certificate.f2).toBe('pass');
    expect(after.text).toBe(before.text);
    expect(after.elementId).toBe(before.elementId);
    expect(after.characterSpacingPt).toBe(rounded);
    expect(after.paragraphs[0]!.runs).toEqual(
      before.paragraphs[0]!.runs.map((run) => ({ ...run, characterSpacingPt: rounded }))
    );
    const root = parseXml(reopened.parts.get(after.partName)!);
    expect(
      elementsByNs(root, NS.drawing, 'rPr')
        .filter((node) => attr(node, 'spc') !== undefined)
        .map((node) => attr(node, 'spc'))
    ).toContain(String(Math.round(characterSpacingPt * 100)));
    expect(
      elementsByNs(root, NS.drawing, 'defRPr').some(
        (node) => attr(node, 'spc') === String(Math.round(characterSpacingPt * 100))
      )
    ).toBe(true);
    const view = inspectDocument(reopened).slides[0]!.elements[0]!;
    expect(view.characterSpacingPt).toBe(rounded);
    expect(view.paragraphs[0]!.runs.every((run) => run.characterSpacingPt === rounded)).toBe(true);
    const slide = reopened.model.slides[0]!;
    const display = displayList(reopened.model, slide.slideId, reopened.parts);
    const paragraphs = display.items.find(
      (item) => item.elementId === element.elementId
    )!.paragraphs!;
    expect(
      paragraphs
        .flatMap((paragraph) => paragraph.runs)
        .every((run) => run.characterSpacingPt === rounded)
    ).toBe(true);
    expect(renderSvg(display)).toContain(`letter-spacing="${(rounded * 1.333).toFixed(4)}"`);
    const text = 'AB😀\n中文';
    const edited = applyCommands(
      reopened,
      pptTextCommands(view as OfficeElement, text) as DocumentCommand[],
      testHost
    );
    const saved = openDocument(edited.output, testHost);
    const savedParagraphs = displayList(
      saved.model,
      saved.model.slides[0]!.slideId,
      saved.parts
    ).items.find((item) => item.elementId === element.elementId)!.paragraphs!;
    expect(savedParagraphs).toEqual(draftParagraphs(paragraphs, text));
    const reset = applyCommands(
      reopened,
      [{ type: 'setElementStyle', elementId: element.elementId, characterSpacingPt: 0 }],
      testHost
    );
    expect(
      openDocument(reset.output, testHost).model.slides[0]!.elements[0]!.characterSpacingPt
    ).toBe(0);
  }
);

test('keeps character spacing in empty paragraph defaults and subsequently typed text', () => {
  const original = openDocument(createPresentation('AB'), testHost);
  const elementId = original.model.slides[0]!.elements[0]!.elementId;
  const empty = applyCommands(
    original,
    [{ type: 'setTextBody', elementId, paragraphs: [{ runs: [] }] }],
    testHost
  );
  const source = openDocument(empty.output, testHost);
  const spaced = applyCommands(
    source,
    [{ type: 'setElementStyle', elementId, characterSpacingPt: 3 }],
    testHost
  );
  const reopened = openDocument(spaced.output, testHost);
  const display = displayList(reopened.model, reopened.model.slides[0]!.slideId, reopened.parts);
  expect(
    display.items.find((item) => item.elementId === elementId)!.paragraphs![0]!.runs[0]!
      .characterSpacingPt
  ).toBe(3);
  const typed = applyCommands(
    reopened,
    [
      {
        type: 'setTextBody',
        elementId,
        stylePolicy: 'preserveRuns',
        expectedText: '',
        paragraphs: [{ runs: [{ text: '新文字' }] }]
      }
    ],
    testHost
  );
  const saved = openDocument(typed.output, testHost);
  expect(
    displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts).items.find(
      (item) => item.elementId === elementId
    )!.paragraphs![0]!.runs[0]!.characterSpacingPt
  ).toBe(3);
});

test('includes added character advances in wrapping and occupancy estimates', () => {
  const make = (characterSpacingPt: number): DisplayParagraph => ({
    align: 'left',
    level: 0,
    runs: [{ text: '中文中文', fontSizePt: 12, characterSpacingPt }]
  });
  expect(wrapParagraph(make(0), 70)).toHaveLength(1);
  expect(wrapParagraph(make(3), 70)).toHaveLength(2);
  expect(wrapParagraph(make(-3), 50)).toHaveLength(1);
  const source = openDocument(createPresentation('中文中文'), testHost).model.slides[0]!
    .elements[0]!;
  const element = { ...source, cxEmu: 70 * 12700, cyEmu: 200 * 12700, fontSize: 16 };
  expect(
    textOccupancy({ ...element, characterSpacingPt: 6 }, [{ text: element.text, fontSizePt: 12 }])
      .estimatedLines
  ).toBeGreaterThan(
    textOccupancy(element, [{ text: element.text, fontSizePt: 12 }]).estimatedLines
  );
  const layout = layoutText([make(3)], 0, 0, 70, 200, 't', 0.75);
  expect(layout.lines).toHaveLength(2);
  expect(layout.lines[0]!.spans[0]!.attributes).toContain(
    `letter-spacing="${(3 * 1.333 * 0.75).toFixed(4)}"`
  );
});

test.each([NaN, Infinity, -20.01, 100.01, 'wide', null])(
  'rejects invalid character spacing %s',
  (characterSpacingPt) => {
    expect(
      capture(() =>
        validateCommands([{ type: 'setElementStyle', elementId: 'example', characterSpacingPt }])
      )
    ).toMatchObject({ code: 'operationInvalid' });
  }
);

test('coerces numeric spacing strings through the normal command path', () => {
  const source = openDocument(createPresentation('AB'), testHost);
  const elementId = source.model.slides[0]!.elements[0]!.elementId;
  const result = applyCommands(
    source,
    [
      {
        type: 'setElementStyle',
        elementId,
        characterSpacingPt: '1.5'
      } as unknown as DocumentCommand
    ],
    testHost
  );
  expect(
    openDocument(result.output, testHost).model.slides[0]!.elements[0]!.characterSpacingPt
  ).toBe(1.5);
});

test('reads paragraph-default spacing and reports mixed explicit and standard runs on imported files', () => {
  const source = openDocument(createPresentation('AB'), testHost);
  const partName = source.model.slides[0]!.partName;
  const parts = Object.fromEntries(source.parts);
  const xml = new TextDecoder().decode(parts[partName]);
  // Keep the real package and shape identity, replacing only its native text.
  parts[partName] = new TextEncoder().encode(
    xml.replace(
      /<a:p>[\s\S]*?<\/a:p>/u,
      '<a:p><a:pPr><a:defRPr spc="225"/></a:pPr><a:r><a:rPr b="1"/><a:t>A</a:t></a:r><a:r><a:rPr spc="0"/><a:t>B</a:t></a:r></a:p>'
    )
  );
  const imported = openDocument(zipFromParts(parts), testHost);
  const view = inspectDocument(imported).slides[0]!.elements[0]!;
  expect(view.characterSpacingPt).toBe(2.25);
  expect(view.paragraphs[0]!.runs.map((run) => run.characterSpacingPt)).toEqual([2.25, 0]);
  const display = displayList(imported.model, imported.model.slides[0]!.slideId, imported.parts);
  expect(
    display.items
      .find((item) => item.elementId === view.elementId)!
      .paragraphs![0]!.runs.map((run) => run.characterSpacingPt)
  ).toEqual([2.25, 0]);
});

test('counts character-spacing advances by grapheme when embedded font metrics are available', () => {
  const fonts = restoreFontMetrics([{ '65': 0.5, '769': 0 }]);
  const paragraph: DisplayParagraph = {
    align: 'left',
    level: 0,
    runs: [{ text: 'A\u0301A\u0301', fontSizePt: 12, characterSpacingPt: 1 }]
  };
  expect(wrapParagraph(paragraph, 19.5, fonts)).toHaveLength(1);
  expect(wrapParagraph(paragraph, 10, fonts).map((line) => line.join(''))).toEqual([
    'A\u0301',
    'A\u0301'
  ]);
});
