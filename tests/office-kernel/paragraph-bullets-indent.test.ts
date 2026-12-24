import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { displayList } from '../../packages/office-kernel/src/render-tree.js';
import { renderSvg } from '../../packages/office-kernel/src/render.js';
import { testHost } from './host.js';

function titleOf(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
}

test('PPT paragraph bullets and indent survive inspect, save and reopen', () => {
  const opened = openDocument(createPresentation('项目符号与缩进'), testHost);
  const element = titleOf(opened);
  const paragraphId = element.paragraphs[0]!.paragraphId;

  const bulletted = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bullet: 'char',
        bulletChar: '•',
        indentLevel: 2
      }
    ],
    testHost
  );
  expect(bulletted.certificate.f2).toBe('pass');

  const reopened = openDocument(bulletted.output, testHost);
  const view = inspectDocument(reopened).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const paragraph = view.paragraphs[0]!;
  expect(paragraph.bullet).toBe('char');
  expect(paragraph.bulletChar).toBe('•');
  expect(paragraph.indentLevel).toBe(2);
  expect(paragraph.text).toBe(element.paragraphs[0]!.text);

  // Numbered bullet replaces the char bullet.
  const numbered = applyCommands(
    reopened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bullet: 'number',
        indentLevel: 1
      }
    ],
    testHost
  );
  expect(numbered.certificate.f2).toBe('pass');
  const numberedView = inspectDocument(
    openDocument(numbered.output, testHost)
  ).slides[0]!.elements.find((item) => item.elementId === element.elementId)!;
  expect(numberedView.paragraphs[0]!.bullet).toBe('number');
  expect(numberedView.paragraphs[0]!.bulletChar).toBeUndefined();
  expect(numberedView.paragraphs[0]!.indentLevel).toBe(1);

  // Clearing the bullet leaves no bullet fields and resets nothing else.
  const cleared = applyCommands(
    openDocument(numbered.output, testHost),
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bullet: 'none'
      }
    ],
    testHost
  );
  expect(cleared.certificate.f2).toBe('pass');
  const clearedView = inspectDocument(
    openDocument(cleared.output, testHost)
  ).slides[0]!.elements.find((item) => item.elementId === element.elementId)!;
  expect(clearedView.paragraphs[0]!.bullet).toBe('none');
  expect(clearedView.paragraphs[0]!.bulletChar).toBeUndefined();
});

test('indentLevel changes the rendered indent even without master level styles', () => {
  const svgAt = (level: number) => {
    const opened = openDocument(createPresentation('缩进渲染'), testHost);
    const element = titleOf(opened);
    const applied = applyCommands(
      opened,
      [
        {
          type: 'setParagraphProps',
          elementId: element.elementId,
          paragraphId: element.paragraphs[0]!.paragraphId,
          indentLevel: level
        }
      ],
      testHost
    );
    expect(applied.certificate.f2).toBe('pass');
    const reopened = openDocument(applied.output, testHost);
    return renderSvg(
      displayList(reopened.model, reopened.model.slides[0]!.slideId, reopened.parts)
    );
  };
  // createPresentation's master carries no txStyles, so the renderer must
  // supply a default per-level step rather than leaving every level at 0.
  expect(svgAt(2)).toContain('data-indent="72.00"');
  expect(svgAt(0)).not.toContain('data-indent="72.00"');
});
