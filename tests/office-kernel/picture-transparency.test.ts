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
  attr,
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

function alphaNode(opened: ReturnType<typeof openDocument>, elementId: string) {
  const native = opened.model.slides[0]!.elements.find((item) => item.elementId === elementId)!;
  const blip = elementsByNs(parseXml(opened.parts.get(native.partName)!), NS.drawing, 'blip')[0];
  return blip && directChildren(blip, NS.drawing, 'alphaModFix')[0];
}
function viewOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  return inspectDocument(opened).slides[0]!.elements.find((item) => item.elementId === elementId)!;
}

test('rejects a non-picture target and out-of-range values', () => {
  const opened = openDocument(createPresentation('校验'), host);
  const title = opened.model.slides[0]!.elements[0]!;
  expect(
    capture(() =>
      validateCommands([
        { type: 'setPictureTransparency', elementId: title.elementId, transparency: 101 }
      ])
    )
  ).toMatchObject({ code: 'operationInvalid' });
  expect(
    capture(() =>
      validateCommands([
        { type: 'setPictureTransparency', elementId: title.elementId, transparency: -1 }
      ])
    )
  ).toMatchObject({ code: 'operationInvalid' });
  expect(
    capture(() =>
      applyCommands(
        opened,
        [{ type: 'setPictureTransparency', elementId: title.elementId, transparency: 50 }],
        host
      )
    )
  ).toMatchObject({ code: 'targetMissing' });
});

test('writes a:blip/a:alphaModFix as the remaining opacity and reports it back', () => {
  const { reopened, picture } = deckWithPicture();
  const result = applyCommands(
    reopened,
    [{ type: 'setPictureTransparency', elementId: picture.elementId, transparency: 25 }],
    host
  );
  expect(result.certificate.f2).toBe('pass');
  const saved = openDocument(result.output, host);
  expect(viewOf(saved, picture.elementId).transparency).toBe(25);
  // amt is the remaining opacity: 25% transparent leaves 75000.
  expect(Number(attr(alphaNode(saved, picture.elementId)!, 'amt'))).toBe(75000);
});

test('0 removes the fade so the source renders untouched', () => {
  const { reopened, picture } = deckWithPicture();
  const applied = applyCommands(
    reopened,
    [{ type: 'setPictureTransparency', elementId: picture.elementId, transparency: 40 }],
    host
  );
  const cleared = applyCommands(
    openDocument(applied.output, host),
    [{ type: 'setPictureTransparency', elementId: picture.elementId, transparency: 0 }],
    host
  );
  const saved = openDocument(cleared.output, host);
  expect(alphaNode(saved, picture.elementId)).toBeUndefined();
  expect(viewOf(saved, picture.elementId).transparency).toBeUndefined();
});

test('renders the fade as a CSS opacity on the image', () => {
  const { reopened, picture } = deckWithPicture();
  const result = applyCommands(
    reopened,
    [{ type: 'setPictureTransparency', elementId: picture.elementId, transparency: 25 }],
    host
  );
  const saved = openDocument(result.output, host);
  const display = displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts);
  const item = display.items.find((entry) => entry.elementId === picture.elementId)!;
  expect(item.transparency).toBe(25);
  expect(renderSvg(display)).toContain('opacity="0.750"');
});
