import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { testHost } from './host.js';

function slideView(opened: ReturnType<typeof openDocument>) {
  return inspectDocument(opened).slides[0]!;
}

test('hides a slide with p:sld@show="0" and shows it again', () => {
  const opened = openDocument(createPresentation('隐藏页'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  expect(slideView(opened).hidden).toBeUndefined();

  const hidden = applyCommands(
    opened,
    [{ type: 'setSlideHidden', slideId, hidden: true }],
    testHost
  );
  expect(hidden.certificate.f2).toBe('pass');
  const hiddenDoc = openDocument(hidden.output, testHost);
  expect(slideView(hiddenDoc).hidden).toBe(true);
  // Hiding must not touch content: the same elements and text remain.
  expect(slideView(hiddenDoc).elements.length).toBe(slideView(opened).elements.length);

  const shown = applyCommands(
    hiddenDoc,
    [{ type: 'setSlideHidden', slideId, hidden: false }],
    testHost
  );
  expect(shown.certificate.f2).toBe('pass');
  expect(slideView(openDocument(shown.output, testHost)).hidden).toBeUndefined();
});

test('repeatedly hiding is idempotent and never duplicates the attribute', () => {
  const opened = openDocument(createPresentation('重复隐藏'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  const first = applyCommands(
    opened,
    [{ type: 'setSlideHidden', slideId, hidden: true }],
    testHost
  );
  const second = applyCommands(
    openDocument(first.output, testHost),
    [{ type: 'setSlideHidden', slideId, hidden: true }],
    testHost
  );
  expect(second.certificate.f2).toBe('pass');
  const reopened = openDocument(second.output, testHost);
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml.match(/ show="/g)?.length).toBe(1);
  expect(slideView(reopened).hidden).toBe(true);
});

test('rejects a missing slide and a non-boolean hidden', () => {
  const opened = openDocument(createPresentation('非法隐藏'), testHost);
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'setSlideHidden',
          slideId: '00000000-0000-5000-8000-000000000000',
          hidden: true
        }
      ],
      testHost
    )
  ).toThrow();
  expect(() =>
    applyCommands(
      opened,
      // The cast bypasses the static type so validation is what rejects it.
      [
        { type: 'setSlideHidden', slideId: opened.model.slides[0]!.slideId, hidden: 'yes' as never }
      ],
      testHost
    )
  ).toThrow(/hidden/);
});
