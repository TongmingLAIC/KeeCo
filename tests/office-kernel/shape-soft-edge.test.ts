import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { validateCommands } from '../../packages/plugins/src/modules/office/kernel/src/validate-command.js';
import type { DocumentCommand } from '../../packages/plugins/src/modules/office/kernel/src/protocol.js';
import {
  parseXml,
  elementsByNs,
  directChildren,
  attr,
  NS
} from '../../packages/plugins/src/modules/office/kernel/src/xml.js';
import { testHost } from './host.js';

function titleOf(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
}
function viewOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  return inspectDocument(opened).slides[0]!.elements.find((item) => item.elementId === elementId)!;
}
function softEdgeOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  const native = opened.model.slides[0]!.elements.find((item) => item.elementId === elementId)!;
  return elementsByNs(parseXml(opened.parts.get(native.partName)!), NS.drawing, 'softEdge')[0];
}

test('adds a soft edge and round-trips the radius through spPr/effectLst', () => {
  const opened = openDocument(createPresentation('柔化'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, softEdgePt: 5 }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const reopened = openDocument(result.output, testHost);
  expect(viewOf(reopened, element.elementId).softEdgePt).toBe(5);
  const softEdge = softEdgeOf(reopened, element.elementId)!;
  expect(Number(attr(softEdge, 'rad'))).toBe(Math.round(5 * 12700));
});

test('changing the radius updates the existing node instead of duplicating it', () => {
  const opened = openDocument(createPresentation('改半径'), testHost);
  const element = titleOf(opened);
  const first = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, softEdgePt: 2.5 }],
    testHost
  );
  const result = applyCommands(
    openDocument(first.output, testHost),
    [{ type: 'setElementStyle', elementId: element.elementId, softEdgePt: 10 }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const reopened = openDocument(result.output, testHost);
  expect(viewOf(reopened, element.elementId).softEdgePt).toBe(10);
  const effects = elementsByNs(
    parseXml(
      reopened.parts.get(
        reopened.model.slides[0]!.elements.find((item) => item.elementId === element.elementId)!
          .partName
      )!
    ),
    NS.drawing,
    'effectLst'
  )[0]!;
  expect(directChildren(effects, NS.drawing, 'softEdge').length).toBe(1);
});

test('softEdgePt 0 removes the effect and clears the model field', () => {
  const opened = openDocument(createPresentation('去柔化'), testHost);
  const element = titleOf(opened);
  const first = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, softEdgePt: 5 }],
    testHost
  );
  const result = applyCommands(
    openDocument(first.output, testHost),
    [{ type: 'setElementStyle', elementId: element.elementId, softEdgePt: 0 }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const reopened = openDocument(result.output, testHost);
  expect(viewOf(reopened, element.elementId).softEdgePt).toBeUndefined();
  expect(softEdgeOf(reopened, element.elementId)).toBeUndefined();
});

test('the SVG renderer blurs the shape for a soft edge', () => {
  const opened = openDocument(createPresentation('渲染'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, softEdgePt: 8 }],
    testHost
  );
  const saved = openDocument(result.output, testHost);
  const svg = renderSvg(displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts));
  expect(svg).toContain('feGaussianBlur');
});

test('rejects an out-of-range or non-numeric soft edge', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const wide = {
    type: 'setElementStyle',
    elementId: element.elementId,
    softEdgePt: 200
  } as unknown as DocumentCommand;
  expect(() => validateCommands([wide])).toThrow();
  const negative = {
    type: 'setElementStyle',
    elementId: element.elementId,
    softEdgePt: -1
  } as unknown as DocumentCommand;
  expect(() => validateCommands([negative])).toThrow();
});
