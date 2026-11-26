import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { validateCommands } from '../../packages/plugins/src/modules/office/kernel/src/validate-command.js';
import type { DocumentCommand } from '../../packages/plugins/src/modules/office/kernel/src/protocol.js';
import { capture, testHost } from './host.js';

function characters(document: ReturnType<typeof openDocument>) {
  const slide = document.model.slides[0]!;
  const element = slide.elements[0]!;
  const item = displayList(document.model, slide.slideId, document.parts).items.find(
    (item) => item.elementId === element.elementId
  )!;
  return item.paragraphs!.flatMap((paragraph) =>
    paragraph.runs.flatMap((run) =>
      [...run.text].map((text) => ({
        text,
        baseline: run.baseline ?? 0,
        fontSizePt: run.fontSizePt,
        underline: run.underline ?? false,
        bold: run.bold ?? false,
        italic: run.italic ?? false,
        strike: run.strike ?? false
      }))
    )
  );
}

test('underlines only the selected scalars without resetting script baselines, and supports reopen and undo', () => {
  const original = openDocument(createPresentation('A😀BC尾'), testHost);
  const elementId = original.model.slides[0]!.elements[0]!.elementId;
  const styled = applyCommands(
    original,
    [
      {
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 1, endScalar: 2 },
        expectedText: '😀',
        baseline: 30000
      },
      {
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 2, endScalar: 3 },
        expectedText: 'B',
        baseline: -25000
      }
    ],
    testHost
  );
  const source = openDocument(styled.output, testHost);
  const before = characters(source);
  const command = {
    type: 'setTextRangeStyle' as const,
    elementId,
    range: { startScalar: 1, endScalar: 4 },
    expectedText: '😀BC',
    underline: true
  };
  const applied = applyCommands(source, [command], testHost);
  expect(applied.certificate.f2).toBe('pass');
  const reopened = openDocument(applied.output, testHost);
  expect(characters(reopened)).toEqual(
    before.map((char, index) => ({
      ...char,
      underline: index >= 1 && index < 4 ? true : char.underline
    }))
  );
  expect(reopened.model.slides[0]!.elements[0]!.elementId).toBe(elementId);

  const cleared = applyCommands(reopened, [{ ...command, underline: false }], testHost);
  expect(characters(openDocument(cleared.output, testHost))).toEqual(before);
  const undone = applyCommands(reopened, applied.inverse, testHost);
  expect(characters(openDocument(undone.output, testHost))).toEqual(before);
  expect(characters(source)).toEqual(before);
});

test.each(['bold', 'italic', 'underline', 'strike'] as const)(
  'applies and clears selected %s without requiring a baseline',
  (field) => {
    const original = openDocument(createPresentation('A😀B尾'), testHost);
    const elementId = original.model.slides[0]!.elements[0]!.elementId;
    const initialized = applyCommands(
      original,
      [{ type: 'setElementStyle', elementId, [field]: false }],
      testHost
    );
    const source = openDocument(initialized.output, testHost);
    const before = characters(source);
    const command = {
      type: 'setTextRangeStyle' as const,
      elementId,
      range: { startScalar: 1, endScalar: 3 },
      expectedText: '😀B',
      [field]: true
    };
    const applied = applyCommands(source, [command], testHost);
    const reopened = openDocument(applied.output, testHost);
    expect(characters(reopened)).toEqual(
      before.map((char, index) => ({
        ...char,
        [field]: index >= 1 && index < 3
      }))
    );
    const cleared = applyCommands(reopened, [{ ...command, [field]: false }], testHost);
    expect(characters(openDocument(cleared.output, testHost))).toEqual(before);
  }
);

test('keeps malformed and empty style patches invalid when baseline is optional', () => {
  const base = {
    type: 'setTextRangeStyle',
    elementId: 'example',
    range: { startScalar: 0, endScalar: 1 },
    expectedText: 'A'
  };
  for (const patch of [
    {},
    { baseline: 100001 },
    { baseline: -100001 },
    { baseline: 0.5 },
    { baseline: '0' },
    { underline: 'yes' }
  ]) {
    expect(capture(() => validateCommands([{ ...base, ...patch }]))).toMatchObject({
      code: 'operationInvalid'
    });
  }
});

test('still enforces exact selection bounds and expected text without baseline', () => {
  const source = openDocument(createPresentation('A😀B尾'), testHost);
  const before = characters(source);
  const elementId = source.model.slides[0]!.elements[0]!.elementId;
  for (const patch of [
    { range: { startScalar: 1, endScalar: 5 }, expectedText: '😀B尾' },
    { range: { startScalar: 1, endScalar: 2 }, expectedText: 'B' }
  ]) {
    const command = {
      type: 'setTextRangeStyle',
      elementId,
      underline: true,
      ...patch
    } as DocumentCommand;
    expect(capture(() => applyCommands(source, [command], testHost))).toMatchObject({
      code: 'textPreconditionFailed'
    });
    expect(characters(source)).toEqual(before);
  }
});

test('applies character spacing to only the selected range and rejects out-of-range values', () => {
  const original = openDocument(createPresentation('AB中文'), testHost);
  const elementId = original.model.slides[0]!.elements[0]!.elementId;
  const applied = applyCommands(
    original,
    [
      {
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 1, endScalar: 3 },
        expectedText: 'B中',
        characterSpacingPt: 2.5
      }
    ],
    testHost
  );
  const reopened = openDocument(applied.output, testHost);
  const runs = reopened.model.slides[0]!.elements[0]!.paragraphs.flatMap((p) => p.runs);
  // The selected scalars are split into their own run; the surrounding text
  // keeps its original run properties with no explicit spacing.
  expect(runs.find((run) => run.text === 'B中')?.characterSpacingPt).toBe(2.5);
  expect(runs.find((run) => run.text === 'A')?.characterSpacingPt).toBeUndefined();
  expect(runs.find((run) => run.text === '文')?.characterSpacingPt).toBeUndefined();

  const base = {
    type: 'setTextRangeStyle',
    elementId,
    range: { startScalar: 0, endScalar: 1 },
    expectedText: 'A'
  };
  for (const characterSpacingPt of [-21, 101, Number.NaN]) {
    expect(
      capture(() => validateCommands([{ ...base, characterSpacingPt }] as DocumentCommand[]))
    ).toMatchObject({ code: 'operationInvalid' });
  }
});

test('empty textColor and baseline 0 clear formatting back to inherited styling', () => {
  const original = openDocument(createPresentation('AB'), testHost);
  const elementId = original.model.slides[0]!.elements[0]!.elementId;
  const style = (document: ReturnType<typeof openDocument>) =>
    document.parts.get(document.model.slides[0]!.partName)!;
  const styled = applyCommands(
    original,
    [
      {
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 0, endScalar: 2 },
        expectedText: 'AB',
        baseline: 30000,
        textColor: '#FF0000'
      }
    ],
    testHost
  );
  const source = openDocument(styled.output, testHost);
  expect(characters(source).every((character) => character.baseline === 30000)).toBe(true);
  expect(new TextDecoder().decode(style(source))).toContain('FF0000');

  // Whole-shape clear: the empty colour must validate, remove the explicit
  // fill (inherit the placeholder/master colour) and reset the script shift.
  const elementCleared = applyCommands(
    source,
    [{ type: 'setElementStyle', elementId, textColor: '', baseline: 0 }],
    testHost
  );
  const elementDocument = openDocument(elementCleared.output, testHost);
  expect(characters(elementDocument).every((character) => character.baseline === 0)).toBe(true);
  expect(new TextDecoder().decode(style(elementDocument))).not.toContain('FF0000');

  // Range clear through setTextRangeStyle shares the same semantics.
  const restyled = applyCommands(
    elementDocument,
    [
      {
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 0, endScalar: 2 },
        expectedText: 'AB',
        baseline: -25000,
        textColor: '#00FF00'
      }
    ],
    testHost
  );
  const rangeSource = openDocument(restyled.output, testHost);
  const rangeCleared = applyCommands(
    rangeSource,
    [
      {
        type: 'setTextRangeStyle',
        elementId,
        range: { startScalar: 0, endScalar: 2 },
        expectedText: 'AB',
        baseline: 0,
        textColor: ''
      }
    ],
    testHost
  );
  const rangeDocument = openDocument(rangeCleared.output, testHost);
  expect(characters(rangeDocument).every((character) => character.baseline === 0)).toBe(true);
  expect(new TextDecoder().decode(style(rangeDocument))).not.toContain('00FF00');
  const invalidBase = {
    type: 'setTextRangeStyle',
    elementId,
    range: { startScalar: 0, endScalar: 1 },
    expectedText: 'A'
  };
  expect(
    capture(() => validateCommands([{ ...invalidBase, textColor: 'red' }] as DocumentCommand[]))
  ).toMatchObject({ code: 'operationInvalid' });
});
