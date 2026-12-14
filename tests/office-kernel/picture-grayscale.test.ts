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
import { createNodeHost } from '../../packages/plugins/src/modules/office/kernel/src/node-host.js';
import {
  parseXml,
  elementsByNs,
  directChildren,
  NS
} from '../../packages/plugins/src/modules/office/kernel/src/xml.js';
import { capture } from './host.js';

const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEUlEQVR4nGJiYGBgAAQAAP//AA8AA/6P688AAAAASUVORw0KGgo'
  ),
  (char) => char.charCodeAt(0)
);
const host = createNodeHost({ approvedAssets: new Map([['logo', PNG]]) });

function deckWithPicture() {
  const opened = openDocument(createPresentation('图片'), host);
  const inserted = applyCommands(
    opened,
    [
      {
        type: 'insertImage',
        slideId: opened.model.slides[0]!.slideId,
        clientRef: 'img',
        assetId: 'logo',
        xEmu: 100000,
        yEmu: 100000,
        cxEmu: 2000000,
        cyEmu: 2000000
      }
    ],
    host
  );
  const reopened = openDocument(inserted.output, host);
  const picture = reopened.model.slides[0]!.elements.find((item) => item.kind === 'picture')!;
  return { reopened, picture };
}

function grayNode(opened: ReturnType<typeof openDocument>, elementId: string) {
  const native = opened.model.slides[0]!.elements.find((item) => item.elementId === elementId)!;
  const blip = elementsByNs(parseXml(opened.parts.get(native.partName)!), NS.drawing, 'blip')[0];
  return blip && directChildren(blip, NS.drawing, 'grayscl')[0];
}
function viewOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  return inspectDocument(opened).slides[0]!.elements.find((item) => item.elementId === elementId)!;
}

test('rejects a non-picture target and a non-boolean flag', () => {
  const opened = openDocument(createPresentation('校验'), host);
  const title = opened.model.slides[0]!.elements[0]!;
  expect(
    capture(() =>
      validateCommands([
        { type: 'setPictureGrayscale', elementId: title.elementId, grayscale: 'yes' }
      ])
    )
  ).toMatchObject({ code: 'operationInvalid' });
  expect(
    capture(() =>
      applyCommands(
        opened,
        [{ type: 'setPictureGrayscale', elementId: title.elementId, grayscale: true }],
        host
      )
    )
  ).toMatchObject({ code: 'targetMissing' });
});

test('writes a:blip/a:grayscl and reports the flag back', () => {
  const { reopened, picture } = deckWithPicture();
  const result = applyCommands(
    reopened,
    [{ type: 'setPictureGrayscale', elementId: picture.elementId, grayscale: true }],
    host
  );
  expect(result.certificate.f2).toBe('pass');
  const saved = openDocument(result.output, host);
  expect(viewOf(saved, picture.elementId).grayscale).toBe(true);
  expect(grayNode(saved, picture.elementId)).toBeDefined();
});

test('false removes the node so the source renders in colour', () => {
  const { reopened, picture } = deckWithPicture();
  const applied = applyCommands(
    reopened,
    [{ type: 'setPictureGrayscale', elementId: picture.elementId, grayscale: true }],
    host
  );
  const cleared = applyCommands(
    openDocument(applied.output, host),
    [{ type: 'setPictureGrayscale', elementId: picture.elementId, grayscale: false }],
    host
  );
  const saved = openDocument(cleared.output, host);
  expect(grayNode(saved, picture.elementId)).toBeUndefined();
  expect(viewOf(saved, picture.elementId).grayscale).toBeUndefined();
});

test('renders the flag as a CSS grayscale filter', () => {
  const { reopened, picture } = deckWithPicture();
  const result = applyCommands(
    reopened,
    [{ type: 'setPictureGrayscale', elementId: picture.elementId, grayscale: true }],
    host
  );
  expect(result.certificate.f2).toBe('pass');
  const saved = openDocument(result.output, host);
  const display = displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts);
  const item = display.items.find((entry) => entry.elementId === picture.elementId)!;
  expect(item.grayscale).toBe(true);
  expect(renderSvg(display)).toContain('grayscale(1)');
});
