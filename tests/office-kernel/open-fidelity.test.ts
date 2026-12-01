import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import {
  displayList,
  renderSvg
} from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { c1Presentation, designedPresentation } from './fixtures.js';
import { testHost } from './host.js';

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

test('opening a designed deck does not rewrite the original package bytes', () => {
  const source = designedPresentation();
  const opened = openDocument(source, testHost);
  expect(sha256(opened.sourceBlob)).toBe(sha256(source));
  expect(opened.sourceDigest).toBe(sha256(source));
  expect(inspectDocument(opened).slides[0]?.elements[0]?.text ?? '').toMatch(/智能体记忆研究记录/);
});

test('opening a C1 package keeps the whole-file hash for inspect', () => {
  const source = c1Presentation();
  const opened = openDocument(source, testHost);
  expect(sha256(opened.sourceBlob)).toBe(sha256(source));
});

test('render keeps master photo backgrounds, shape picture fills and inherited pictures', () => {
  const opened = openDocument(designedPresentation(), testHost);
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  const svg = renderSvg(list);
  expect(list.profile).toBe('high-fidelity-vector');
  expect(list.backgroundImage ?? '').toMatch(/^data:image\/png;base64,/);
  expect(svg).toMatch(/<image href="data:image\/png;base64,/);
  expect(
    list.backgroundImage,
    'photo background must not collapse to a blank white slide'
  ).toBeTruthy();
  const picture = list.items.find((item) => item.name === 'Picture 2');
  expect(picture, 'slide picture that inherits layout geometry must remain visible').toBeTruthy();
  expect(picture!.x > 0 && picture!.y > 0 && picture!.width > 0 && picture!.height > 0).toBe(true);
  expect(picture!.imageUrl ?? '').toMatch(/^data:image\/png;base64,/);
  expect(picture!.crop, 'a:srcRect crop must stay on the inherited picture').toBeTruthy();
  expect(svg).toMatch(/clip-path="url\(#crop-/);
  const filled = list.items.find((item) => item.name === 'Title 1');
  expect(filled?.fill?.kind).toBe('image');
  const custom = list.items.find((item) => item.name === 'Custom 4');
  expect(custom?.shapePath ?? '').toMatch(/^M[\d.]+,[\d.]+L[\d.]+,[\d.]+L[\d.]+,[\d.]+Z$/);
  expect(svg).toMatch(/<path d="M[\d.]+,[\d.]+L[\d.]+,[\d.]+L[\d.]+,[\d.]+Z"/);
  const shadow = list.items.find((item) => item.name === 'Shadow 5');
  expect(shadow?.shadow, 'outerShdw must become a tree shadow').toBeTruthy();
  expect(shadow?.glow, 'glow must become a tree glow').toBeTruthy();
  expect(svg).toMatch(/<feDropShadow /);
  expect(svg).toMatch(/<feFlood /);
  const arc = list.items.find((item) => item.name === 'Arc 6');
  expect(arc?.shapePath ?? '').toMatch(/A[\d.]+,[\d.]+ /);
  expect(svg).toMatch(/<path d="[^"]*A[\d.]+,[\d.]+ /);
  expect(list.items.find((item) => item.name === 'Heart 7')?.shapePath).toBeTruthy();
  const tiled = list.items.find((item) => item.name === 'Tile 8');
  expect(tiled?.fill?.tile).toBeTruthy();
  expect(svg).toMatch(/<pattern /);
  expect(list.items.find((item) => item.name === 'Gif 9')?.imageUrl ?? '').toMatch(
    /^data:image\/gif;base64,/
  );
  const wmf = list.items.find((item) => item.name === 'Wmf 10');
  expect(wmf?.vectorSvg?.body.includes('polygon'), 'WMF subset must emit SVG vectors').toBe(true);
  expect(svg).toMatch(/<polygon /);
  const chart = list.items.find((item) => item.name === 'Chart 11');
  expect(chart?.chartView?.kind).toBe('column');
  expect(chart?.chartView?.categories).toEqual(['Q1', 'Q2']);
  expect(svg).toMatch(/季度/);
  const art = list.items.find((item) => item.name === 'SmartArt 12');
  expect(art?.smartArtView?.nodes.map((node) => node.text)).toEqual(['记忆', '检索']);
  expect(svg).toMatch(/记忆/);
  expect(list.backgroundFill?.crop).toBeTruthy();
  expect(list.coverage.missing.length).toBe(0);
});

test.each([
  { slideFlag: '', layoutFlag: '', layoutVisible: true, masterVisible: true },
  { slideFlag: '0', layoutFlag: '1', layoutVisible: false, masterVisible: false },
  { slideFlag: 'true', layoutFlag: 'false', layoutVisible: true, masterVisible: false }
])(
  'renders the correct background graphics for slide flag "$slideFlag" and layout flag "$layoutFlag"',
  ({ slideFlag, layoutFlag, layoutVisible, masterVisible }) => {
    const parts = Object.fromEntries(openDocument(designedPresentation(), testHost).parts);
    const editPart = (part: string, edit: (xml: string) => string) => {
      parts[part] = new TextEncoder().encode(edit(new TextDecoder().decode(parts[part])));
    };
    const shape = (id: number, name: string) =>
      `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3657600" cy="380000"/></a:xfrm>' +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
      `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${name}</a:t></a:r></a:p></p:txBody></p:sp>`;
    editPart('ppt/slideMasters/slideMaster1.xml', (xml) =>
      xml.replace('</p:spTree>', `${shape(20, 'Master watermark')}</p:spTree>`)
    );
    editPart('ppt/slideLayouts/slideLayout1.xml', (xml) =>
      (layoutFlag
        ? xml.replace('<p:sldLayout ', `<p:sldLayout showMasterSp="${layoutFlag}" `)
        : xml
      ).replace('</p:spTree>', `${shape(21, 'Layout footer')}</p:spTree>`)
    );
    if (slideFlag)
      editPart('ppt/slides/slide1.xml', (xml) =>
        xml.replace('<p:sld ', `<p:sld showMasterSp="${slideFlag}" `)
      );

    const opened = openDocument(zipFromParts(parts), testHost);
    const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
    const svg = renderSvg(list);
    expect(svg.includes('Master watermark')).toBe(masterVisible);
    expect(svg.includes('Layout footer')).toBe(layoutVisible);
    expect(list.backgroundImage).toMatch(/^data:image\/png;base64,/);
    expect(list.items.find((item) => item.name === 'Picture 2')?.width).toBeGreaterThan(0);
  }
);
