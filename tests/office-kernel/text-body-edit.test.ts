import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { displayList } from '../../packages/office-kernel/src/render.js';
import { draftParagraphs } from '../../packages/plugins/src/modules/office/client/officePptTextLayout.js';
import { pptTextCommands } from '../../packages/plugins/src/modules/office/client/officeTextEdit.js';
import type { DocumentCommand } from '../../packages/office-kernel/src/protocol.js';
import type { OfficeElement } from '../../src/client/shared/api/types/office.js';
import { capture, testHost } from './host.js';
import { preserveTextBodyRuns } from '../../packages/office-kernel/src/text-body-edit.js';
import { zipFromParts } from '../../packages/office-kernel/src/zip.js';
import { validateCommands } from '../../packages/office-kernel/src/validate-command.js';
import { parseXml, directChildren, NS } from '../../packages/office-kernel/src/xml.js';

function fixture() {
  const initial = openDocument(createPresentation('AB😀CD'), testHost);
  const elementId = initial.model.slides[0]!.elements[0]!.elementId;
  const body = applyCommands(
    initial,
    [
      {
        type: 'setTransform',
        elementId,
        xEmu: 100000,
        yEmu: 100000,
        cxEmu: 8000000,
        cyEmu: 6000000
      },
      {
        type: 'setTextBody',
        elementId,
        paragraphs: [{ runs: [{ text: 'AB😀CD' }] }, { runs: [{ text: 'TAIL' }] }]
      }
    ],
    testHost
  );
  const opened = openDocument(body.output, testHost);
  const paragraphs = opened.model.slides[0]!.elements[0]!.paragraphs;
  const styled = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId,
        paragraphId: paragraphs[0]!.paragraphId,
        align: 'right'
      },
      {
        type: 'setParagraphProps',
        elementId,
        paragraphId: paragraphs[1]!.paragraphId,
        align: 'center'
      },
      {
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 2, endScalar: 5 },
        expectedText: '😀CD',
        underline: true,
        italic: true,
        baseline: 30000,
        textColor: '#ff0000',
        fontSizePt: 20,
        fontLatin: 'Courier New'
      },
      {
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 6, endScalar: 10 },
        expectedText: 'TAIL',
        textColor: '#008800',
        strike: true
      }
    ],
    testHost
  );
  return openDocument(styled.output, testHost);
}

function item(document: ReturnType<typeof openDocument>) {
  const slide = document.model.slides[0]!;
  return displayList(document.model, slide.slideId, document.parts).items.find(
    (item) => item.elementId === slide.elements[0]!.elementId
  )!;
}

function characterStyles(paragraphs: NonNullable<ReturnType<typeof item>['paragraphs']>) {
  return paragraphs.flatMap((paragraph) =>
    paragraph.runs.flatMap((run) => {
      const { text, ...style } = run;
      return [...text].map((text) => ({ text, ...style }));
    })
  );
}

test.each([
  'AB\n😀CD\nTAIL',
  'AB😀\nCD\nTAIL',
  '\nAB😀CD\nTAIL',
  'AB😀CD\n\nTAIL',
  'AB😀CD\nTAIL\n',
  'AB😀CDTAIL',
  'A\nB😀\nCD\nTAIL',
  'AB\n😀CDTAIL'
])('retains every existing character style across paragraph edits: %j', (text) => {
  const source = fixture();
  const before = item(source).paragraphs!;
  const view = inspectDocument(source).slides[0]!.elements[0]! as OfficeElement;
  const commands = pptTextCommands(view, text) as DocumentCommand[];
  const saved = applyCommands(source, commands, testHost);
  const reopened = openDocument(saved.output, testHost);
  const after = item(reopened).paragraphs!;
  expect(reopened.model.slides[0]!.elements[0]!.text).toBe(text);
  expect(saved.certificate.f2).toBe('pass');
  expect(characterStyles(after)).toEqual(characterStyles(before));
  expect(characterStyles(draftParagraphs(before, text))).toEqual(characterStyles(before));
  expect(draftParagraphs(before, text)).toEqual(after);
  for (const paragraph of after) {
    if (paragraph.runs.map((run) => run.text).join('') === 'TAIL')
      expect(paragraph.align).toBe('center');
  }
  if (text === 'AB\n😀CD\nTAIL') {
    const undone = applyCommands(reopened, saved.inverse, testHost);
    expect(item(openDocument(undone.output, testHost)).paragraphs).toEqual(before);
  }
});

test('edits text after a native soft break through inspect, UI commands, save and reopen', () => {
  const initial = openDocument(createPresentation('before'), testHost);
  const parts = new Map(initial.parts);
  const slidePart = 'ppt/slides/slide1.xml';
  const xml = new TextDecoder().decode(parts.get(slidePart));
  parts.set(
    slidePart,
    new TextEncoder().encode(
      xml.replace(
        /<a:p>.*?<\/a:p>/,
        '<a:p><a:r><a:t>第一行</a:t></a:r><a:br/><a:r><a:t>第二行</a:t></a:r></a:p>'
      )
    )
  );
  const source = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const view = inspectDocument(source).slides[0]!.elements[0]! as OfficeElement;
  expect(view.text).toBe('第一行\n第二行');
  expect(view.capability).toBe('editableVerified');
  const result = applyCommands(
    source,
    pptTextCommands(view, '第一行\n第二行改') as DocumentCommand[],
    testHost
  );
  const reopened = openDocument(result.output, testHost);
  const after = inspectDocument(reopened).slides[0]!.elements[0]!;
  expect(after.text).toBe('第一行\n第二行改');
  expect(after.capability).toBe('editableVerified');
  expect(new TextDecoder().decode(reopened.parts.get(slidePart))).toContain('<a:br/>');
});

test('keeps native soft breaks when a structural edit adds ordinary paragraphs', () => {
  const initial = openDocument(createPresentation('before'), testHost);
  const parts = new Map(initial.parts);
  const slidePart = 'ppt/slides/slide1.xml';
  const xml = new TextDecoder().decode(parts.get(slidePart));
  parts.set(
    slidePart,
    new TextEncoder().encode(
      xml.replace(
        /<a:p>.*?<\/a:p>/,
        '<a:p><a:r><a:t>第一行</a:t></a:r><a:br/><a:r><a:t>第二行</a:t></a:r></a:p>'
      )
    )
  );
  const source = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const view = inspectDocument(source).slides[0]!.elements[0]! as OfficeElement;
  const text = '第一行\n第二行\n新增段落';
  const commands = pptTextCommands(view, text) as DocumentCommand[];
  expect(commands[0]).toMatchObject({ type: 'setTextBody', stylePolicy: 'preserveRuns' });
  const saved = applyCommands(source, commands, testHost);
  const reopened = openDocument(saved.output, testHost);
  const after = inspectDocument(reopened).slides[0]!.elements[0]!;
  expect(after.text).toBe(text);
  expect(after.paragraphs.map((paragraph) => paragraph.text)).toEqual([
    '第一行\n第二行',
    '新增段落'
  ]);
  expect(new TextDecoder().decode(reopened.parts.get(slidePart))).toContain('<a:br/>');
});

test('inserts a native soft break at a paragraph offset and can undo it', () => {
  const source = fixture();
  const element = source.model.slides[0]!.elements[0]!;
  const paragraph = element.paragraphs[0]!;
  const result = applyCommands(
    source,
    [
      {
        type: 'setSoftBreak',
        elementId: element.elementId,
        paragraphId: paragraph.paragraphId,
        offset: 2,
        expectedText: paragraph.text,
        action: 'insert'
      }
    ],
    testHost
  );
  const reopened = openDocument(result.output, testHost);
  const after = inspectDocument(reopened).slides[0]!.elements[0]!;
  expect(after.text).toBe('AB\n😀CD\nTAIL');
  expect(new TextDecoder().decode(reopened.parts.get(element.partName))).toContain('<a:br');
  const undone = applyCommands(reopened, result.inverse, testHost);
  expect(inspectDocument(openDocument(undone.output, testHost)).slides[0]!.elements[0]!.text).toBe(
    'AB😀CD\nTAIL'
  );
});

test('inherits inserted multiline text from the insertion run and retains unaffected suffixes', () => {
  const source = fixture();
  const before = item(source).paragraphs!;
  const view = inspectDocument(source).slides[0]!.elements[0]! as OfficeElement;
  const text = 'AB😀C新增\n文字D\nTAIL';
  const result = applyCommands(source, pptTextCommands(view, text) as DocumentCommand[], testHost);
  const after = item(openDocument(result.output, testHost)).paragraphs!;
  expect(draftParagraphs(before, text)).toEqual(after);
  const chars = characterStyles(after);
  const expected = characterStyles(before);
  expect(chars.slice(0, 4)).toEqual(expected.slice(0, 4));
  expect(chars.slice(-5)).toEqual(expected.slice(-5));
  for (const char of chars.slice(4, 8))
    expect(char).toMatchObject({
      underline: true,
      italic: true,
      baseline: 30000,
      color: '#ff0000'
    });
});

test('rejects a stale rich-text source before replacing paragraphs', () => {
  const source = fixture();
  const elementId = source.model.slides[0]!.elements[0]!.elementId;
  expect(
    capture(() =>
      applyCommands(
        source,
        [
          {
            type: 'setTextBody',
            elementId,
            stylePolicy: 'preserveRuns',
            expectedText: 'stale',
            paragraphs: [{ runs: [{ text: 'new' }] }]
          }
        ],
        testHost
      )
    )
  ).toMatchObject({ code: 'textPreconditionFailed' });
  expect(source.model.slides[0]!.elements[0]!.text).toBe('AB😀CD\nTAIL');
});

test('retains complete native run properties and paragraph defaults when splitting and merging', () => {
  const properties =
    '<a:rPr lang="zh-CN" kern="1200"><a:highlight><a:srgbClr val="FFFF00"/></a:highlight><a:hlinkClick r:id="rId1"/></a:rPr>';
  const defaults =
    '<a:defRPr sz="2400" u="sng"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:defRPr>';
  const xml = `<a:txBody xmlns:a="${NS.drawing}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><a:p><a:pPr algn="r"/><a:r>${properties}<a:t>AB</a:t></a:r><a:endParaRPr lang="zh-CN"/></a:p><a:p><a:pPr algn="ctr">${defaults}</a:pPr><a:r><a:t>CD</a:t></a:r></a:p></a:txBody>`;
  const bytes = new TextEncoder().encode(xml);
  const paragraphs = directChildren(parseXml(bytes), NS.drawing, 'p');
  const split = preserveTextBodyRuns(bytes, paragraphs, 'A\nB\nCD');
  expect(split.split(properties)).toHaveLength(3);
  expect(split).toContain('<a:pPr algn="r"/>');
  expect(split).toContain('<a:endParaRPr lang="zh-CN"/>');
  const merged = preserveTextBodyRuns(bytes, paragraphs, 'ABCD');
  expect(merged).toContain(properties);
  expect(merged).toContain(defaults.replaceAll('defRPr', 'rPr'));
});

test('validates the style-preserving text-body contract without accepting rich-text overrides', () => {
  const command = {
    type: 'setTextBody',
    elementId: 'example',
    stylePolicy: 'preserveRuns',
    expectedText: 'AB',
    paragraphs: [{ runs: [{ text: 'A' }] }, { runs: [{ text: 'B' }] }]
  };
  expect(() => validateCommands([command])).not.toThrow();
  for (const invalid of [
    { ...command, expectedText: undefined },
    { ...command, paragraphs: [{ runs: [null] }] },
    { ...command, paragraphs: [{ runs: [{ text: 'A', lang: 'en' }] }] },
    { ...command, paragraphs: [{ runs: [{ text: 'A', fontSizeHundredths: 2400 }] }] },
    { ...command, paragraphs: [{ runs: [{ text: 'A\nB' }] }] }
  ])
    expect(capture(() => validateCommands([invalid]))).toMatchObject({ code: 'operationInvalid' });
});

test.each(['', '\n', '\n\n'])(
  'retains typing style when the edited body contains only empty paragraphs: %j',
  (text) => {
    const source = fixture();
    const view = inspectDocument(source).slides[0]!.elements[0]! as OfficeElement;
    const result = applyCommands(
      source,
      pptTextCommands(view, text) as DocumentCommand[],
      testHost
    );
    const reopened = openDocument(result.output, testHost);
    expect(reopened.model.slides[0]!.elements[0]!.text).toBe(text);
    expect(draftParagraphs(item(source).paragraphs!, text)).toEqual(item(reopened).paragraphs);
  }
);
