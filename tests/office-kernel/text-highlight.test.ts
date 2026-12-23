import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { displayList, renderSvg } from '../../packages/office-kernel/src/render.js';
import { pptTextCommands } from '../../packages/plugins/src/modules/office/client/officeTextEdit.js';
import { draftParagraphs } from '../../packages/plugins/src/modules/office/client/officePptTextLayout.js';
import { validateCommands } from '../../packages/office-kernel/src/validate-command.js';
import { zipFromParts } from '../../packages/office-kernel/src/zip.js';
import {
  parseXml,
  elementsByNs,
  NS,
  attr,
  directChildren
} from '../../packages/office-kernel/src/xml.js';
import type { DocumentCommand } from '../../packages/office-kernel/src/protocol.js';
import type { OfficeElement } from '../../src/client/shared/api/types/office.js';
import { capture, testHost } from './host.js';

test('sets, replaces and clears highlights without changing text or other styles across reopen and newline editing', () => {
  const original = openDocument(createPresentation('AB😀中文'), testHost);
  const elementId = original.model.slides[0]!.elements[0]!.elementId;
  const styled = applyCommands(
    original,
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
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 1, endScalar: 3 },
        expectedText: 'B😀',
        underline: true,
        baseline: 30000,
        textColor: '#ff0000'
      },
      { type: 'setElementStyle', elementId, characterSpacingPt: 1.5 }
    ],
    testHost
  );
  let source = openDocument(styled.output, testHost);
  const before = source.model.slides[0]!.elements[0]!;
  for (const highlightColor of ['#ffff00', '#00FF00', 'transparent']) {
    const result = applyCommands(
      source,
      [{ type: 'setElementStyle', elementId, highlightColor }],
      testHost
    );
    expect(result.certificate.f2).toBe('pass');
    source = openDocument(result.output, testHost);
    const after = source.model.slides[0]!.elements[0]!;
    expect(after.text).toBe(before.text);
    expect(after.paragraphs[0]!.runs).toEqual(
      before.paragraphs[0]!.runs.map((run) => ({
        ...run,
        highlightColor:
          highlightColor === 'transparent' ? highlightColor : highlightColor.toUpperCase()
      }))
    );
    const view = inspectDocument(source).slides[0]!.elements[0]!;
    expect(view.highlightColor).toBe(
      highlightColor === 'transparent' ? highlightColor : highlightColor.toUpperCase()
    );
    const list = displayList(source.model, source.model.slides[0]!.slideId, source.parts);
    const paragraphs = list.items.find((item) => item.elementId === elementId)!.paragraphs!;
    expect(
      paragraphs
        .flatMap((p) => p.runs)
        .every((run) => run.highlightColor?.toLowerCase() === highlightColor.toLowerCase())
    ).toBe(true);
    expect(renderSvg(list).includes('data-office-decoration="highlight"')).toBe(
      highlightColor !== 'transparent'
    );
    const text = 'AB😀\n中文';
    const edited = applyCommands(
      source,
      pptTextCommands(view as OfficeElement, text) as DocumentCommand[],
      testHost
    );
    const reopened = openDocument(edited.output, testHost);
    expect(
      displayList(reopened.model, reopened.model.slides[0]!.slideId, reopened.parts).items.find(
        (item) => item.elementId === elementId
      )!.paragraphs
    ).toEqual(draftParagraphs(paragraphs, text));
  }
});

test('places native highlight after fill/effects and before fonts for simultaneous and later style edits', () => {
  const original = openDocument(createPresentation('原生格式'), testHost);
  const elementId = original.model.slides[0]!.elements[0]!.elementId;
  let source = original;
  for (const patch of [
    { highlightColor: '#ffff00', textColor: '#123456', fontLatin: 'Arial', fontEa: '宋体' },
    { highlightColor: '#00ff00' },
    { textColor: '#654321' }
  ]) {
    const result = applyCommands(
      source,
      [{ type: 'setElementStyle', elementId, ...patch }],
      testHost
    );
    source = openDocument(result.output, testHost);
    const root = parseXml(source.parts.get(source.model.slides[0]!.partName)!);
    for (const node of [
      ...elementsByNs(root, NS.drawing, 'rPr'),
      ...elementsByNs(root, NS.drawing, 'defRPr')
    ]) {
      const names = node.children
        .filter((node) => node.kind === 'element')
        .map((node) => (node.kind === 'element' ? node.localName : ''));
      if (!names.includes('highlight')) continue;
      expect(names.filter((name) => name === 'highlight')).toHaveLength(1);
      if (names.includes('solidFill'))
        expect(names.indexOf('solidFill')).toBeLessThan(names.indexOf('highlight'));
      if (names.includes('latin'))
        expect(names.indexOf('highlight')).toBeLessThan(names.indexOf('latin'));
    }
  }
});

test('inherits paragraph highlight, reads theme colors and explicitly clears inherited highlight on empty text', () => {
  const original = openDocument(createPresentation('AB'), testHost);
  const parts = Object.fromEntries(original.parts);
  const partName = original.model.slides[0]!.partName;
  const xml = new TextDecoder().decode(parts[partName]);
  parts[partName] = new TextEncoder().encode(
    xml.replace(
      /<a:p>[\s\S]*?<\/a:p>/u,
      '<a:p><a:pPr><a:defRPr><a:highlight><a:schemeClr val="accent1"/></a:highlight></a:defRPr></a:pPr><a:r><a:rPr b="1"/><a:t>A</a:t></a:r><a:r><a:rPr><a:highlight><a:srgbClr val="FFFFFF"><a:alpha val="0"/></a:srgbClr></a:highlight></a:rPr><a:t>B</a:t></a:r></a:p>'
    )
  );
  const imported = openDocument(zipFromParts(parts), testHost);
  const view = inspectDocument(imported).slides[0]!.elements[0]!;
  expect(view.highlightColor).toMatch(/^#[0-9A-F]{6}$/);
  expect(view.paragraphs[0]!.runs[1]!.highlightColor).toBe('transparent');
  const empty = applyCommands(
    imported,
    [
      {
        type: 'setTextBody',
        elementId: view.elementId,
        stylePolicy: 'preserveRuns',
        expectedText: 'AB',
        paragraphs: [{ runs: [{ text: '' }] }]
      }
    ],
    testHost
  );
  const source = openDocument(empty.output, testHost);
  const cleared = applyCommands(
    source,
    [{ type: 'setElementStyle', elementId: view.elementId, highlightColor: 'transparent' }],
    testHost
  );
  const reopened = openDocument(cleared.output, testHost);
  const typed = applyCommands(
    reopened,
    [
      {
        type: 'setTextBody',
        elementId: view.elementId,
        stylePolicy: 'preserveRuns',
        expectedText: '',
        paragraphs: [{ runs: [{ text: '新内容' }] }]
      }
    ],
    testHost
  );
  const after = openDocument(typed.output, testHost);
  expect(
    renderSvg(displayList(after.model, after.model.slides[0]!.slideId, after.parts))
  ).not.toContain('data-office-decoration="highlight"');
  const root = parseXml(after.parts.get(partName)!);
  expect(
    elementsByNs(root, NS.drawing, 'highlight').every((node) => {
      const color = directChildren(node, NS.drawing, 'srgbClr')[0];
      return (
        color &&
        directChildren(color, NS.drawing, 'alpha').some((alpha) => attr(alpha, 'val') === '0')
      );
    })
  ).toBe(true);
});

test.each(['yellow', '#fff', '#GGGGGG', 'url(#paint)', null, 123])(
  'rejects invalid highlight %s',
  (highlightColor) => {
    expect(
      capture(() =>
        validateCommands([{ type: 'setElementStyle', elementId: 'example', highlightColor }])
      )
    ).toMatchObject({ code: 'operationInvalid' });
  }
);

test('sets, clears and undoes a Unicode selection highlight across styled runs and paragraphs without changing surrounding text', () => {
  const original = openDocument(createPresentation('A😀B'), testHost);
  const elementId = original.model.slides[0]!.elements[0]!.elementId;
  const prepared = applyCommands(
    original,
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
        paragraphs: [{ runs: [{ text: 'A😀B' }] }, { runs: [{ text: 'CD尾' }] }]
      },
      { type: 'setElementStyle', elementId, highlightColor: '#ffff00', characterSpacingPt: 1.5 },
      {
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 1, endScalar: 3 },
        expectedText: '😀B',
        baseline: 30000,
        underline: true,
        textColor: '#ff0000'
      }
    ],
    testHost
  );
  const source = openDocument(prepared.output, testHost);
  const characters = (doc: typeof source) =>
    displayList(doc.model, doc.model.slides[0]!.slideId, doc.parts)
      .items.find((item) => item.elementId === elementId)!
      .paragraphs!.flatMap((paragraph) =>
        paragraph.runs.flatMap((run) => {
          const { text, ...style } = run;
          return [...text].map((text) => ({ text, ...style }));
        })
      );
  const before = characters(source);
  for (const highlightColor of ['#00ff00', 'transparent']) {
    const result = applyCommands(
      source,
      [
        {
          type: 'setTextRangeStyle',
          elementId,
          range: { startScalar: 1, endScalar: 6 },
          expectedText: '😀B\nCD',
          highlightColor
        }
      ],
      testHost
    );
    expect(result.certificate.f2).toBe('pass');
    const reopened = openDocument(result.output, testHost);
    expect(characters(reopened)).toEqual(
      before.map((character, index) =>
        index >= 1 && index < 5 ? { ...character, highlightColor } : character
      )
    );
    expect(reopened.model.slides[0]!.elements[0]!.text).toBe(
      source.model.slides[0]!.elements[0]!.text
    );
    const undone = applyCommands(reopened, result.inverse, testHost);
    expect(characters(openDocument(undone.output, testHost))).toEqual(before);
  }
  for (const patch of [
    { expectedText: 'stale' },
    { range: { startScalar: 1, endScalar: 99 } },
    { highlightColor: '#fff' }
  ]) {
    expect(() =>
      applyCommands(
        source,
        [
          {
            type: 'setTextRangeStyle',
            elementId,
            range: { startScalar: 1, endScalar: 6 },
            expectedText: '😀B\nCD',
            highlightColor: '#00ff00',
            ...patch
          }
        ],
        testHost
      )
    ).toThrow();
  }
  expect(characters(source)).toEqual(before);
});
