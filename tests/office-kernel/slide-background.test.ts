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

test('overrides one slide background and drops the override on inherit', () => {
  const opened = openDocument(createPresentation('单页背景'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  const before = slideView(opened).backgroundColor;

  const colored = applyCommands(
    opened,
    [{ type: 'setSlideBackground', slideId, color: '#123456' }],
    testHost
  );
  expect(colored.certificate.f2).toBe('pass');
  const coloredDoc = openDocument(colored.output, testHost);
  expect(slideView(coloredDoc).backgroundColor?.toUpperCase()).toBe('#123456');
  // The override must not touch the slide's elements.
  expect(slideView(coloredDoc).elements.length).toBe(slideView(opened).elements.length);

  const restored = applyCommands(
    coloredDoc,
    [{ type: 'setSlideBackground', slideId, color: 'inherit' }],
    testHost
  );
  expect(restored.certificate.f2).toBe('pass');
  // Back to whatever the layout/master supplied.
  expect(slideView(openDocument(restored.output, testHost)).backgroundColor).toBe(before);
});

test('rewrites an existing override without stacking a second bg node', () => {
  const opened = openDocument(createPresentation('覆盖背景'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  const first = applyCommands(
    opened,
    [{ type: 'setSlideBackground', slideId, color: '#112233' }],
    testHost
  );
  const second = applyCommands(
    openDocument(first.output, testHost),
    [{ type: 'setSlideBackground', slideId, color: '#445566' }],
    testHost
  );
  expect(second.certificate.f2).toBe('pass');
  const reopened = openDocument(second.output, testHost);
  expect(slideView(reopened).backgroundColor?.toUpperCase()).toBe('#445566');
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml.match(/<p:bg\b/g)?.length).toBe(1);
});

test('rejects an invalid colour and a missing slide', () => {
  const opened = openDocument(createPresentation('非法背景'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  expect(() =>
    applyCommands(opened, [{ type: 'setSlideBackground', slideId, color: 'red' }], testHost)
  ).toThrow();
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'setSlideBackground',
          slideId: '00000000-0000-5000-8000-000000000000',
          color: '#123456'
        }
      ],
      testHost
    )
  ).toThrow();
});
