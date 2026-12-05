import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { validateCommands } from '../../packages/plugins/src/modules/office/kernel/src/validate-command.js';
import type { DocumentCommand } from '../../packages/plugins/src/modules/office/kernel/src/protocol.js';
import {
  parseXml,
  elementsByNs,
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

test('sets uniform text-body margins, round-tripping through bodyPr', () => {
  const opened = openDocument(createPresentation('边距'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        textInsets: { left: 182880, right: 182880, top: 182880, bottom: 182880 }
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const reopened = openDocument(result.output, testHost);
  const view = viewOf(reopened, element.elementId);
  expect(view.textInsetsEmu).toEqual({ left: 182880, right: 182880, top: 182880, bottom: 182880 });

  const native = reopened.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const bodyPr = elementsByNs(
    parseXml(reopened.parts.get(native.partName)!),
    NS.drawing,
    'bodyPr'
  )[0]!;
  expect(Number(attr(bodyPr, 'lIns'))).toBe(182880);
  expect(Number(attr(bodyPr, 'tIns'))).toBe(182880);
});

test('a partial margin update keeps the other sides', () => {
  const opened = openDocument(createPresentation('单边'), testHost);
  const element = titleOf(opened);
  const first = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        textInsets: { left: 182880, right: 182880, top: 182880, bottom: 182880 }
      }
    ],
    testHost
  );
  const reopened = openDocument(first.output, testHost);
  const result = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, textInsets: { left: 0 } }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const view = viewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.textInsetsEmu).toEqual({ left: 0, right: 182880, top: 182880, bottom: 182880 });
});

test('rejects an out-of-range margin and an empty object', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const wide = {
    type: 'setElementStyle',
    elementId: element.elementId,
    textInsets: { left: 2_000_000 }
  } as unknown as DocumentCommand;
  expect(() => validateCommands([wide])).toThrow();
  const empty = {
    type: 'setElementStyle',
    elementId: element.elementId,
    textInsets: {}
  } as unknown as DocumentCommand;
  expect(() => validateCommands([empty])).toThrow();
});
