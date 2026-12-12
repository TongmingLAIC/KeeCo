import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { buildRenderTree } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { testHost } from './host.js';

function slideView(opened: ReturnType<typeof openDocument>) {
  return inspectDocument(opened).slides[0]!;
}

test('writes a footer text box and reads it back', () => {
  const opened = openDocument(createPresentation('页脚'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  expect(slideView(opened).footer).toBeUndefined();

  const applied = applyCommands(
    opened,
    [{ type: 'setSlideFooter', slideId, text: '机密 · 2026' }],
    testHost
  );
  expect(applied.certificate.f2).toBe('pass');
  const footerDoc = openDocument(applied.output, testHost);
  expect(slideView(footerDoc).footer).toBe('机密 · 2026');

  const slide = footerDoc.model.slides[0]!;
  const xml = new TextDecoder().decode(footerDoc.parts.get(slide.partName)!);
  // The footer is a type="ftr" placeholder shape so readers recognise it.
  expect(xml).toContain('<p:ph type="ftr"/>');
  expect(xml).toContain('机密 · 2026');
  // It renders as a visible slide item, not an inherited decoration.
  const tree = buildRenderTree(footerDoc.model, slide.slideId, footerDoc.parts);
  const footer = tree.items.find(
    (item) =>
      item.kind === 'shape' &&
      item.paragraphs?.some((paragraph) => paragraph.runs.some((run) => run.text === '机密 · 2026'))
  );
  expect(footer).toBeDefined();
  expect(footer!.decoration).toBeFalsy();
});

test('replaces the existing footer instead of adding a second one', () => {
  const opened = openDocument(createPresentation('替换页脚'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  const once = applyCommands(
    opened,
    [{ type: 'setSlideFooter', slideId, text: '第一版' }],
    testHost
  );
  const twice = applyCommands(
    openDocument(once.output, testHost),
    [{ type: 'setSlideFooter', slideId, text: '第二版' }],
    testHost
  );
  const reopened = openDocument(twice.output, testHost);
  const slide = reopened.model.slides[0]!;
  const xml = new TextDecoder().decode(reopened.parts.get(slide.partName)!);
  expect(xml.match(/<p:ph type="ftr"\/>/g)?.length).toBe(1);
  expect(slideView(reopened).footer).toBe('第二版');
  expect(xml).not.toContain('第一版');
});

test('clears the footer with an empty string, leaving no placeholder behind', () => {
  const opened = openDocument(createPresentation('清除页脚'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  const added = applyCommands(
    opened,
    [{ type: 'setSlideFooter', slideId, text: '待删' }],
    testHost
  );
  const cleared = applyCommands(
    openDocument(added.output, testHost),
    [{ type: 'setSlideFooter', slideId, text: '' }],
    testHost
  );
  const reopened = openDocument(cleared.output, testHost);
  const slide = reopened.model.slides[0]!;
  const xml = new TextDecoder().decode(reopened.parts.get(slide.partName)!);
  expect(xml).not.toContain('type="ftr"');
  expect(slideView(reopened).footer).toBeUndefined();
});

test('rejects a missing slide and an over-long footer', () => {
  const opened = openDocument(createPresentation('非法页脚'), testHost);
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'setSlideFooter',
          slideId: '00000000-0000-5000-8000-000000000000',
          text: 'x'
        }
      ],
      testHost
    )
  ).toThrow();
  expect(() =>
    applyCommands(
      opened,
      [
        { type: 'setSlideFooter', slideId: opened.model.slides[0]!.slideId, text: 'x'.repeat(1025) }
      ],
      testHost
    )
  ).toThrow(/1024/);
});
