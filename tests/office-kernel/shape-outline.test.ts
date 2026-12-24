import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { validateCommands } from '../../packages/office-kernel/src/validate-command.js';
import type { DocumentCommand } from '../../packages/office-kernel/src/protocol.js';
import { parseXml, elementsByNs, attr, NS } from '../../packages/office-kernel/src/xml.js';
import { testHost } from './host.js';

function titleOf(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
}
function viewOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  return inspectDocument(opened).slides[0]!.elements.find((item) => item.elementId === elementId)!;
}

test('sets a shape outline colour and width, round-tripping through spPr/ln', () => {
  const opened = openDocument(createPresentation('边框'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        lineColor: '#FF0000',
        lineWidthPt: 2.25
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const reopened = openDocument(result.output, testHost);
  const view = viewOf(reopened, element.elementId);
  expect(view.lineColor).toBe('#FF0000');
  expect(view.lineWidthPt).toBe(2.25);

  const native = reopened.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const ln = elementsByNs(parseXml(reopened.parts.get(native.partName)!), NS.drawing, 'ln')[0]!;
  expect(Number(attr(ln, 'w'))).toBe(Math.round(2.25 * 12700));
});

test('a width-only change keeps an existing outline colour', () => {
  const first = applyCommands(
    openDocument(createPresentation('宽度'), testHost),
    (() => {
      const opened = openDocument(createPresentation('宽度'), testHost);
      const element = titleOf(opened);
      return [
        {
          type: 'setElementStyle' as const,
          elementId: element.elementId,
          lineColor: '#00FF00',
          lineWidthPt: 1
        }
      ];
    })(),
    testHost
  );
  const reopened = openDocument(first.output, testHost);
  const element = titleOf(reopened);
  const result = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, lineWidthPt: 4 }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const view = viewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.lineColor).toBe('#00FF00');
  expect(view.lineWidthPt).toBe(4);
});

test('lineColor "none" removes the outline', () => {
  const opened = openDocument(createPresentation('移除'), testHost);
  const element = titleOf(opened);
  const withLine = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, lineColor: '#123456' }],
    testHost
  );
  const reopened = openDocument(withLine.output, testHost);
  expect(viewOf(reopened, element.elementId).lineColor).toBe('#123456');
  const result = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, lineColor: 'none' }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  expect(
    viewOf(openDocument(result.output, testHost), element.elementId).lineColor
  ).toBeUndefined();
});

test('rejects an invalid outline colour and an out-of-range width', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const bad = {
    type: 'setElementStyle',
    elementId: element.elementId,
    lineColor: 'red'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([bad])).toThrow();
  const wide = {
    type: 'setElementStyle',
    elementId: element.elementId,
    lineWidthPt: 40
  } as unknown as DocumentCommand;
  expect(() => validateCommands([wide])).toThrow();
});
