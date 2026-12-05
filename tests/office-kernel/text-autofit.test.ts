import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { testHost } from './host.js';

function titleOf(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
}
function elementView(opened: ReturnType<typeof openDocument>, elementId: string) {
  return inspectDocument(opened).slides[0]!.elements.find((item) => item.elementId === elementId)!;
}

test('sets each auto-fit mode on the text body and reads it back', () => {
  for (const mode of ['shrinkText', 'resizeShape', 'none'] as const) {
    const opened = openDocument(createPresentation('自适应'), testHost);
    const element = titleOf(opened);
    const result = applyCommands(
      opened,
      [{ type: 'setElementStyle', elementId: element.elementId, autoFit: mode }],
      testHost
    );
    expect(result.certificate.f2).toBe('pass');
    const view = elementView(openDocument(result.output, testHost), element.elementId);
    expect(view.autoFit).toBe(mode);
    // The text is untouched by a body-level fit change.
    expect(view.text).toBe(elementView(opened, element.elementId).text);
  }
});

test('switching modes replaces the previous fit node instead of stacking', () => {
  const opened = openDocument(createPresentation('切换自适应'), testHost);
  const element = titleOf(opened);
  const shrink = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, autoFit: 'shrinkText' }],
    testHost
  );
  const resize = applyCommands(
    openDocument(shrink.output, testHost),
    [{ type: 'setElementStyle', elementId: element.elementId, autoFit: 'resizeShape' }],
    testHost
  );
  expect(resize.certificate.f2).toBe('pass');
  const reopened = openDocument(resize.output, testHost);
  expect(elementView(reopened, element.elementId).autoFit).toBe('resizeShape');
  const xml = new TextDecoder().decode(
    reopened.parts.get(
      reopened.model.slides[0]!.elements.find((el) => el.elementId === element.elementId)!.partName
    )!
  );
  expect(xml).toContain('spAutoFit');
  expect(xml).not.toContain('normAutofit');
});

test('rejects an unknown auto-fit mode', () => {
  const opened = openDocument(createPresentation('非法自适应'), testHost);
  const element = titleOf(opened);
  expect(() =>
    applyCommands(
      opened,
      // The cast bypasses the static type so validation is what rejects it.
      [{ type: 'setElementStyle', elementId: element.elementId, autoFit: 'grow' as never }],
      testHost
    )
  ).toThrow();
});
