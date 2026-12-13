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

// A 1x1 PNG lets the picture path run end to end; command JSON never carries
// image bytes, so the host only needs the asset approved.
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEUlEQVR4nGJiYGBgAAQAAP//AA8AA/6P688AAAAASUVORw0KGgo'
  ),
  (char) => char.charCodeAt(0)
);
const host = createNodeHost({ approvedAssets: new Map([['logo', PNG]]) });

/** Insert a 1x1 PNG on the first slide and return the reopened deck plus the
 *  new picture's elementId. */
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

function lumNode(opened: ReturnType<typeof openDocument>, elementId: string) {
  const native = opened.model.slides[0]!.elements.find((item) => item.elementId === elementId)!;
  const blip = elementsByNs(parseXml(opened.parts.get(native.partName)!), NS.drawing, 'blip')[0];
  return blip && directChildren(blip, NS.drawing, 'lum')[0];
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
        { type: 'setPictureLum', elementId: title.elementId, brightness: 101, contrast: 0 }
      ])
    )
  ).toMatchObject({ code: 'operationInvalid' });
  expect(
    capture(() =>
      validateCommands([
        { type: 'setPictureLum', elementId: title.elementId, brightness: 0, contrast: -101 }
      ])
    )
  ).toMatchObject({ code: 'operationInvalid' });
  expect(
    capture(() =>
      applyCommands(
        opened,
        [{ type: 'setPictureLum', elementId: title.elementId, brightness: 10, contrast: 10 }],
        host
      )
    )
  ).toMatchObject({ code: 'targetMissing' });
});

test('writes a:blip/a:lum brightness and contrast and reports them back', () => {
  const { reopened, picture } = deckWithPicture();
  const result = applyCommands(
    reopened,
    [{ type: 'setPictureLum', elementId: picture.elementId, brightness: 20, contrast: -15 }],
    host
  );
  expect(result.certificate.f2).toBe('pass');
  const saved = openDocument(result.output, host);
  expect(viewOf(saved, picture.elementId).lum).toEqual({ brightness: 20, contrast: -15 });
  const lum = lumNode(saved, picture.elementId)!;
  expect(Number(attr(lum, 'bright'))).toBe(20000);
  expect(Number(attr(lum, 'contrast'))).toBe(-15000);
});

test('0/0 removes the adjustment so the source renders untouched', () => {
  const { reopened, picture } = deckWithPicture();
  const applied = applyCommands(
    reopened,
    [{ type: 'setPictureLum', elementId: picture.elementId, brightness: 40, contrast: 10 }],
    host
  );
  const cleared = applyCommands(
    openDocument(applied.output, host),
    [{ type: 'setPictureLum', elementId: picture.elementId, brightness: 0, contrast: 0 }],
    host
  );
  const saved = openDocument(cleared.output, host);
  expect(lumNode(saved, picture.elementId)).toBeUndefined();
  expect(viewOf(saved, picture.elementId).lum).toBeUndefined();
});

test('renders the adjustment as a CSS brightness/contrast filter', () => {
  const { reopened, picture } = deckWithPicture();
  const result = applyCommands(
    reopened,
    [{ type: 'setPictureLum', elementId: picture.elementId, brightness: 50, contrast: 25 }],
    host
  );
  const saved = openDocument(result.output, host);
  const display = displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts);
  const item = display.items.find((entry) => entry.elementId === picture.elementId)!;
  expect(item.lum).toEqual({ brightness: 50, contrast: 25 });
  const svg = renderSvg(display);
  expect(svg).toContain('brightness(1.500)');
  expect(svg).toContain('contrast(1.250)');
});
