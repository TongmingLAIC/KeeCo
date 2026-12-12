import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { createNodeHost } from '../../packages/plugins/src/modules/office/kernel/src/node-host.js';

// 1×1 transparent PNG; any PNG byte stream is accepted by insertImage.
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEUlEQVR4nGJiYGBgAAQAAP//AA8AA/6P688AAAAASUVORK5CYII='
  ),
  (char) => char.charCodeAt(0)
);

function withPicture() {
  const host = createNodeHost({ approvedAssets: new Map([['logo', PNG]]) });
  const opened = openDocument(createPresentation('裁剪'), host);
  const inserted = applyCommands(
    opened,
    [
      {
        type: 'insertImage',
        slideId: opened.model.slides[0]!.slideId,
        clientRef: 'img',
        assetId: 'logo',
        xEmu: 0,
        yEmu: 0,
        cxEmu: 1_000_000,
        cyEmu: 1_000_000
      }
    ],
    host
  );
  const reopened = openDocument(inserted.output, host);
  const elementId = inspectDocument(reopened).slides[0]!.elements.find(
    (element) => element.kind === 'picture'
  )!.elementId;
  return { host, opened: reopened, elementId };
}

test('crops a picture and reports the insets on inspect', () => {
  const { host, opened, elementId } = withPicture();
  const applied = applyCommands(
    opened,
    [{ type: 'setPictureCrop', elementId, crop: { left: 10, top: 5, right: 10, bottom: 5 } }],
    host
  );
  expect(applied.certificate.f2).toBe('pass');
  const reopened = openDocument(applied.output, host);
  const picture = inspectDocument(reopened).slides[0]!.elements.find(
    (element) => element.elementId === elementId
  )!;
  expect(picture.crop).toEqual({ left: 10, top: 5, right: 10, bottom: 5 });
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  // OOXML stores srcRect as 1/100000 of 100%; 10% is 10000, 5% is 5000.
  expect(xml).toMatch(/<a:srcRect l="10000" t="5000" r="10000" b="5000"\/>/);
});

test('replaces an existing crop instead of stacking srcRect elements', () => {
  const { host, opened, elementId } = withPicture();
  const first = applyCommands(
    opened,
    [{ type: 'setPictureCrop', elementId, crop: { left: 10, top: 0, right: 0, bottom: 0 } }],
    host
  );
  const second = applyCommands(
    openDocument(first.output, host),
    [{ type: 'setPictureCrop', elementId, crop: { left: 0, top: 20, right: 0, bottom: 0 } }],
    host
  );
  expect(second.certificate.f2).toBe('pass');
  const reopened = openDocument(second.output, host);
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml.match(/<a:srcRect /g)?.length).toBe(1);
  const picture = inspectDocument(reopened).slides[0]!.elements.find(
    (element) => element.elementId === elementId
  )!;
  expect(picture.crop).toEqual({ left: 0, top: 20, right: 0, bottom: 0 });
});

test('clears the crop when every inset is zero', () => {
  const { host, opened, elementId } = withPicture();
  const cropped = applyCommands(
    opened,
    [{ type: 'setPictureCrop', elementId, crop: { left: 15, top: 15, right: 15, bottom: 15 } }],
    host
  );
  const cleared = applyCommands(
    openDocument(cropped.output, host),
    [{ type: 'setPictureCrop', elementId, crop: { left: 0, top: 0, right: 0, bottom: 0 } }],
    host
  );
  expect(cleared.certificate.f2).toBe('pass');
  const reopened = openDocument(cleared.output, host);
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml).not.toMatch(/<a:srcRect/);
  const picture = inspectDocument(reopened).slides[0]!.elements.find(
    (element) => element.elementId === elementId
  )!;
  expect(picture.crop).toBeUndefined();
});

test('rejects insets that hide the whole image or target a non-picture', () => {
  const { host, opened, elementId } = withPicture();
  expect(() =>
    applyCommands(
      opened,
      [{ type: 'setPictureCrop', elementId, crop: { left: 50, top: 0, right: 50, bottom: 0 } }],
      host
    )
  ).toThrow(/visible/);
  expect(() =>
    applyCommands(
      opened,
      [{ type: 'setPictureCrop', elementId, crop: { left: 0, top: 60, right: 0, bottom: 60 } }],
      host
    )
  ).toThrow(/visible/);
  const shape = inspectDocument(opened).slides[0]!.elements.find(
    (element) => element.kind === 'shape'
  )!;
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'setPictureCrop',
          elementId: shape.elementId,
          crop: { left: 5, top: 5, right: 5, bottom: 5 }
        }
      ],
      host
    )
  ).toThrow(/pictures/);
});
