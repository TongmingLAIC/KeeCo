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
function slideXml(opened: ReturnType<typeof openDocument>) {
  return new TextDecoder().decode(opened.parts.get(opened.model.slides[0]!.partName)!);
}

test('writes a fade transition with a duration and reports it on inspect', () => {
  const opened = openDocument(createPresentation('切换'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  expect(slideView(opened).transition).toBeUndefined();

  const applied = applyCommands(
    opened,
    [{ type: 'setSlideTransition', slideId, effect: 'fade', durationMs: 1500 }],
    testHost
  );
  expect(applied.certificate.f2).toBe('pass');
  const reopened = openDocument(applied.output, testHost);
  expect(slideView(reopened).transition).toEqual({ effect: 'fade', durationMs: 1500 });
  const xml = slideXml(reopened);
  expect(xml).toMatch(/<p:transition>/);
  expect(xml).toMatch(/<p:sldTransition dur="1500"\/>/);
  expect(xml).toMatch(/<p:fade\/>/);
  // Restyling the transition never touches slide content.
  expect(slideView(reopened).elements.length).toBe(slideView(opened).elements.length);
});

test('replaces an existing transition in place and carries the direction for push', () => {
  const opened = openDocument(createPresentation('推入'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  const first = applyCommands(
    opened,
    [{ type: 'setSlideTransition', slideId, effect: 'fade' }],
    testHost
  );
  const pushed = applyCommands(
    openDocument(first.output, testHost),
    [{ type: 'setSlideTransition', slideId, effect: 'push', durationMs: 800 }],
    testHost
  );
  expect(pushed.certificate.f2).toBe('pass');
  const reopened = openDocument(pushed.output, testHost);
  const xml = slideXml(reopened);
  expect(xml.match(/<p:transition>/g)?.length).toBe(1);
  expect(xml).toMatch(/<p:push dir="u"\/>/);
  expect(xml).not.toMatch(/<p:fade\/>/);
  expect(slideView(reopened).transition).toEqual({ effect: 'push', durationMs: 800 });
});

test('removes the transition with "none" and leaves no empty element', () => {
  const opened = openDocument(createPresentation('无切换'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  const withFade = applyCommands(
    opened,
    [{ type: 'setSlideTransition', slideId, effect: 'fade' }],
    testHost
  );
  const cleared = applyCommands(
    openDocument(withFade.output, testHost),
    [{ type: 'setSlideTransition', slideId, effect: 'none' }],
    testHost
  );
  expect(cleared.certificate.f2).toBe('pass');
  const reopened = openDocument(cleared.output, testHost);
  expect(slideView(reopened).transition).toBeUndefined();
  expect(slideXml(reopened)).not.toMatch(/<p:transition/);
});

test('rejects an unknown effect, an out-of-range duration and a missing slide', () => {
  const opened = openDocument(createPresentation('非法切换'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  expect(() =>
    applyCommands(
      opened,
      // The cast bypasses the static type so validation is what rejects it.
      [{ type: 'setSlideTransition', slideId, effect: 'spin' as never }],
      testHost
    )
  ).toThrow(/effect/);
  expect(() =>
    applyCommands(
      opened,
      [{ type: 'setSlideTransition', slideId, effect: 'fade', durationMs: 120_000 }],
      testHost
    )
  ).toThrow(/durationMs/);
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'setSlideTransition',
          slideId: '00000000-0000-5000-8000-000000000000',
          effect: 'fade'
        }
      ],
      testHost
    )
  ).toThrow();
});
