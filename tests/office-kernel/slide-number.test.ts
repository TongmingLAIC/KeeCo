import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { buildRenderTree } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { testHost } from './host.js';

function slideView(opened: ReturnType<typeof openDocument>, index = 0) {
  return inspectDocument(opened).slides[index]!;
}

/** A two-slide deck so a number on the second slide renders as "2". */
function twoSlides() {
  const opened = openDocument(createPresentation('编号'), testHost);
  const applied = applyCommands(
    opened,
    [{ type: 'insertSlide', clientRef: 'second', title: '第二页' }],
    testHost
  );
  return openDocument(applied.output, testHost);
}

test('shows a slide-number field and reads it back', () => {
  const opened = twoSlides();
  const slideId = opened.model.slides[1]!.slideId;
  expect(slideView(opened, 1).slideNumber).toBeUndefined();

  const applied = applyCommands(
    opened,
    [{ type: 'setSlideNumber', slideId, show: true }],
    testHost
  );
  expect(applied.certificate.f2).toBe('pass');
  const numbered = openDocument(applied.output, testHost);
  expect(slideView(numbered, 1).slideNumber).toBe(true);

  const slide = numbered.model.slides[1]!;
  const xml = new TextDecoder().decode(numbered.parts.get(slide.partName)!);
  // The number is a sldNum placeholder holding a slide-number field.
  expect(xml).toContain('<p:ph type="sldNum"/>');
  expect(xml).toContain('type="slidenum"');
});

test('renders the live slide position rather than the cached field text', () => {
  const opened = twoSlides();
  const slideId = opened.model.slides[1]!.slideId;
  const applied = applyCommands(
    opened,
    [{ type: 'setSlideNumber', slideId, show: true }],
    testHost
  );
  const numbered = openDocument(applied.output, testHost);
  const slide = numbered.model.slides[1]!;
  const tree = buildRenderTree(numbered.model, slide.slideId, numbered.parts);
  const number = tree.items.find(
    (item) =>
      item.kind === 'shape' && item.paragraphs?.some((p) => p.runs.some((run) => run.text === '2'))
  );
  expect(number).toBeDefined();
  expect(number!.decoration).toBeFalsy();
});

test('is idempotent and hides again with show false', () => {
  const opened = twoSlides();
  const slideId = opened.model.slides[1]!.slideId;
  const once = applyCommands(opened, [{ type: 'setSlideNumber', slideId, show: true }], testHost);
  const twice = applyCommands(
    openDocument(once.output, testHost),
    [{ type: 'setSlideNumber', slideId, show: true }],
    testHost
  );
  const reopened = openDocument(twice.output, testHost);
  const slide = reopened.model.slides[1]!;
  const xml = new TextDecoder().decode(reopened.parts.get(slide.partName)!);
  expect(xml.match(/<p:ph type="sldNum"\/>/g)?.length).toBe(1);

  const cleared = applyCommands(
    reopened,
    [{ type: 'setSlideNumber', slideId, show: false }],
    testHost
  );
  const hidden = openDocument(cleared.output, testHost);
  expect(slideView(hidden, 1).slideNumber).toBeUndefined();
  const hiddenXml = new TextDecoder().decode(hidden.parts.get(hidden.model.slides[1]!.partName)!);
  expect(hiddenXml).not.toContain('sldNum');
});

test('rejects a missing slide and a non-boolean show', () => {
  const opened = openDocument(createPresentation('非法编号'), testHost);
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'setSlideNumber',
          slideId: '00000000-0000-5000-8000-000000000000',
          show: true
        }
      ],
      testHost
    )
  ).toThrow();
  expect(() =>
    applyCommands(
      opened,
      // @ts-expect-error show must be a boolean
      [{ type: 'setSlideNumber', slideId: opened.model.slides[0]!.slideId, show: 'yes' }],
      testHost
    )
  ).toThrow(/boolean/);
});
