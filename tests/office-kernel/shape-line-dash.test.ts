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
function lnOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  const native = opened.model.slides[0]!.elements.find((item) => item.elementId === elementId)!;
  return elementsByNs(parseXml(opened.parts.get(native.partName)!), NS.drawing, 'ln')[0]!;
}

test('sets an outline dash alongside colour, round-tripping through prstDash', () => {
  const opened = openDocument(createPresentation('线型'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        lineColor: '#000000',
        lineWidthPt: 2,
        lineDash: 'dash'
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const reopened = openDocument(result.output, testHost);
  const view = viewOf(reopened, element.elementId);
  expect(view.lineColor).toBe('#000000');
  expect(view.lineDash).toBe('dash');
  const ln = lnOf(reopened, element.elementId);
  expect(attr(directChildren(ln, NS.drawing, 'prstDash')[0]!, 'val')).toBe('dash');
});

test('a dash-only change keeps the existing colour and width', () => {
  const opened = openDocument(createPresentation('保色'), testHost);
  const element = titleOf(opened);
  const first = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        lineColor: '#123456',
        lineWidthPt: 3
      }
    ],
    testHost
  );
  const result = applyCommands(
    openDocument(first.output, testHost),
    [{ type: 'setElementStyle', elementId: element.elementId, lineDash: 'dot' }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const view = viewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.lineColor).toBe('#123456');
  expect(view.lineWidthPt).toBe(3);
  expect(view.lineDash).toBe('dot');
});

test('solid restores a continuous line and clears the dash', () => {
  const opened = openDocument(createPresentation('实线'), testHost);
  const element = titleOf(opened);
  const dashed = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        lineColor: '#000000',
        lineDash: 'lgDash'
      }
    ],
    testHost
  );
  const result = applyCommands(
    openDocument(dashed.output, testHost),
    [{ type: 'setElementStyle', elementId: element.elementId, lineDash: 'solid' }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const reopened = openDocument(result.output, testHost);
  expect(viewOf(reopened, element.elementId).lineDash).toBeUndefined();
  expect(directChildren(lnOf(reopened, element.elementId), NS.drawing, 'prstDash').length).toBe(0);
});

test('the SVG renderer draws a dashed outline', () => {
  const opened = openDocument(createPresentation('渲染'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        lineColor: '#000000',
        lineDash: 'dash'
      }
    ],
    testHost
  );
  const saved = openDocument(result.output, testHost);
  const svg = renderSvg(displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts));
  expect(svg).toContain('stroke-dasharray=');
});

test('rejects an unknown dash preset', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const bad = {
    type: 'setElementStyle',
    elementId: element.elementId,
    lineDash: 'wavy'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([bad])).toThrow();
});
