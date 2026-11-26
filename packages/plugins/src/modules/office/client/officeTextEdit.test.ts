import { expect, it } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import { pptTextCommands } from './officeTextEdit';

function makeShape(
  paragraphs: Array<{ paragraphId: string; text: string }>,
  text = paragraphs.map((paragraph) => paragraph.text).join('\n')
): OfficeElement {
  return {
    elementId: 'shape-1',
    kind: 'shape',
    name: 'TextBox 1',
    capability: 'editableVerified',
    text,
    paragraphs
  };
}

it('falls back to setTextBody instead of truncating a paragraph that contains a soft line break', () => {
  const element = makeShape([{ paragraphId: 'p0', text: '第一行\n第二行' }]);
  expect(pptTextCommands(element, '第一行\n第二行改')).toEqual([
    {
      type: 'setTextBody',
      elementId: 'shape-1',
      stylePolicy: 'preserveRuns',
      expectedText: '第一行\n第二行',
      paragraphs: [{ runs: [{ text: '第一行' }] }, { runs: [{ text: '第二行改' }] }],
      allowOverflow: true
    }
  ]);
});

it('targets only the edited ordinary paragraph when an earlier paragraph contains a soft line break', () => {
  const element = makeShape([
    { paragraphId: 'p0', text: '第一行\n第二行' },
    { paragraphId: 'p1', text: '尾段' }
  ]);
  expect(pptTextCommands(element, '第一行\n第二行\n尾段改')).toEqual([
    {
      type: 'replaceTextRange',
      elementId: 'shape-1',
      paragraphId: 'p1',
      range: { startScalar: 2, endScalar: 2 },
      expectedText: '',
      text: '改',
      stylePolicy: 'inheritRangeStart',
      allowOverflow: true
    }
  ]);
});

it('emits setTextBody without preserveRuns when typing into an empty shape with no paragraphs', () => {
  const element = makeShape([], '');
  expect(pptTextCommands(element, '标题')).toEqual([
    {
      type: 'setTextBody',
      elementId: 'shape-1',
      paragraphs: [{ runs: [{ text: '标题' }] }],
      allowOverflow: true
    }
  ]);
});

it('keeps minimal per-paragraph replaceTextRange for ordinary multi-paragraph edits', () => {
  const element = makeShape([
    { paragraphId: 'p0', text: '第一段' },
    { paragraphId: 'p1', text: '第二段' }
  ]);
  expect(pptTextCommands(element, '第一段\n第二段改')).toEqual([
    {
      type: 'replaceTextRange',
      elementId: 'shape-1',
      paragraphId: 'p1',
      range: { startScalar: 3, endScalar: 3 },
      expectedText: '',
      text: '改',
      stylePolicy: 'inheritRangeStart',
      allowOverflow: true
    }
  ]);
});
