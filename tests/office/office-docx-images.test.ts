import { describe, expect, test } from 'vitest';
import { PNG } from 'pngjs';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';
import { WordImageReader } from '../../packages/office/src/docx-images.js';
import { scopeAuthorizeCommand } from '../../packages/office/src/review-scope.js';
import { ComputeHost } from '../../packages/office/src/worker-host.js';

const engine = new DocxFormatEngine();
const encode = (value: string) => new TextEncoder().encode(value);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
function source() {
  const created = engine.create('图片编辑', 'blank').document;
  return engine.apply(created, [
    { type: 'insertParagraph', text: '图前😀图后说明' },
    { type: 'setRunStyle', blockId: 'p2', bold: true }
  ]).document;
}
function png(color = 255) {
  const image = new PNG({ width: 12, height: 8 });
  image.data.fill(color);
  return PNG.sync.write(image);
}
const assets = new Map([
  ['book', png()],
  ['green', png(120)]
]);
const insert = {
  type: 'insertImage',
  blockId: 'p2',
  segmentIndex: 0,
  start: 3,
  assetId: 'book',
  widthPt: 90,
  alt: '书本 "示意" & <图>'
};
const picture = (content: Uint8Array, index = 0) =>
  (
    engine.inspect(content).metadata['blocks'] as {
      blockId: string;
      textSegments?: string[];
      images?: {
        imageId: string;
        imageIndex: number;
        editable: boolean;
        widthPt: number;
        heightPt: number;
        alt: string;
      }[];
    }[]
  ).find((block) => block.blockId === 'p2')!.images![index]!;

describe('native Word picture editing', () => {
  test('inserts between Unicode characters and keeps original text and run properties', () => {
    const original = source(),
      result = engine.apply(original, [insert], assets);
    const image = picture(result.document);
    expect(image).toMatchObject({
      editable: true,
      imageIndex: 0,
      widthPt: 90,
      heightPt: 60,
      alt: insert.alt
    });
    expect(
      (
        result.metadata['blocks'] as {
          blockId: string;
          text: string;
          textSegments?: string[];
          runs?: { format: { bold?: boolean } }[];
        }[]
      ).find((block) => block.blockId === 'p2')
    ).toMatchObject({
      text: '图前😀图后说明',
      textSegments: ['图前😀', '图后说明'],
      runs: [{ format: { bold: true } }, { format: { bold: true } }]
    });
    const archive = new OoxmlPackage(result.document);
    expect(new WordImageReader(archive).render(image.imageId).imageBytes).toEqual(
      new Uint8Array(assets.get('book')!)
    );
    for (const name of new OoxmlPackage(original)
      .names()
      .filter(
        (name) =>
          !['word/document.xml', 'word/_rels/document.xml.rels', '[Content_Types].xml'].includes(
            name
          )
      ))
      expect(archive.part(name)).toEqual(new OoxmlPackage(original).part(name));
  });
  test('copies on replacement and never changes another occurrence sharing the same resource', () => {
    const two = engine.apply(
      source(),
      [insert, { ...insert, segmentIndex: 1, start: 4, alt: '第二幅' }],
      assets
    ).document;
    const archive = new OoxmlPackage(two),
      first = picture(two),
      second = picture(two, 1);
    const shared = archive.replace(
      'word/document.xml',
      encode(
        decode(archive.part('word/document.xml')).replace(
          `r:embed="${second.imageId}"`,
          `r:embed="${first.imageId}"`
        )
      )
    );
    expect(() =>
      engine.apply(
        shared,
        [{ type: 'replaceImage', blockId: 'p2', imageId: first.imageId, assetId: 'green' }],
        assets
      )
    ).toThrow(/ambiguous/);
    const result = engine.apply(
      shared,
      [
        {
          type: 'replaceImage',
          blockId: 'p2',
          imageId: first.imageId,
          imageIndex: 0,
          assetId: 'green'
        }
      ],
      assets
    ).document;
    const reader = new WordImageReader(new OoxmlPackage(result));
    expect(reader.render(picture(result).imageId).imageBytes).toEqual(
      new Uint8Array(assets.get('green')!)
    );
    expect(reader.render(picture(result, 1).imageId).imageBytes).toEqual(
      new Uint8Array(assets.get('book')!)
    );
    expect(picture(result)).toMatchObject({ widthPt: 90, heightPt: 60 });
    for (const name of archive
      .names()
      .filter(
        (name) =>
          name !== 'word/document.xml' &&
          name !== 'word/_rels/document.xml.rels' &&
          name !== '[Content_Types].xml'
      ))
      expect(new OoxmlPackage(result).part(name)).toEqual(archive.part(name));
  });
  test('resizes both native extents, keeps aspect ratio, updates alt and deletes only the picture', () => {
    const original = engine.apply(source(), [insert], assets).document,
      image = picture(original);
    const resized = engine.apply(original, [
      {
        type: 'setImageProperties',
        blockId: 'p2',
        imageId: image.imageId,
        widthPt: 144,
        alt: '新说明'
      }
    ]).document;
    expect(picture(resized)).toMatchObject({ widthPt: 144, heightPt: 96, alt: '新说明' });
    expect(
      decode(new OoxmlPackage(resized).part('word/document.xml')).match(
        /cx="1828800" cy="1219200"/g
      )
    ).toHaveLength(2);
    const removed = engine.apply(resized, [
      { type: 'deleteImage', blockId: 'p2', imageId: image.imageId }
    ]);
    expect(
      (removed.metadata['blocks'] as { blockId: string; text: string; images?: unknown[] }[]).find(
        (block) => block.blockId === 'p2'
      )
    ).toMatchObject({ text: '图前😀图后说明' });
    expect(new OoxmlPackage(removed.document).part('word/media/officeImage1.png')).toEqual(
      new Uint8Array(assets.get('book')!)
    );
  });
  test('inserts on both empty sides and between two pictures inside a shared native run', () => {
    const original = engine.apply(source(), [insert], assets).document;
    const archive = new OoxmlPackage(original),
      xml = decode(archive.part('word/document.xml'));
    const drawing = xml.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0];
    const compact = xml.replace(
      /<w:p\b[^>]*w14:paraId="00000002"[^>]*>[\s\S]*?<\/w:p>/,
      `<w:p w14:paraId="00000002"><w:r><w:rPr><w:b/></w:rPr>${drawing}</w:r></w:p>`
    );
    expect(compact).not.toEqual(xml);
    const only = archive.replace('word/document.xml', encode(compact));
    const result = engine.apply(
      only,
      [
        { ...insert, segmentIndex: 0, start: 0, alt: '前' },
        { ...insert, segmentIndex: 2, start: 0, alt: '后' }
      ],
      assets
    );
    const block = (
      result.metadata['blocks'] as {
        blockId: string;
        textSegments?: string[];
        images?: unknown[];
      }[]
    ).find((block) => block.blockId === 'p2')!;
    expect(block.textSegments).toEqual(['', '', '', '']);
    expect(block.images).toHaveLength(3);
  });
  test('rejects malformed targets, invalid assets, grapheme splits and outside-paragraph edits', () => {
    const original = source();
    expect(() => engine.apply(original, [{ ...insert, assetId: 'missing' }], assets)).toThrow(
      /authorized/
    );
    expect(() =>
      engine.apply(original, [{ ...insert, arbitraryPath: '../../secret' }], assets)
    ).toThrow(/requires/);
    const combined = engine.apply(original, [
      { type: 'setTextBody', blockId: 'p2', text: 'a\u0301b' }
    ]).document;
    expect(() => engine.apply(combined, [{ ...insert, start: 1 }], assets)).toThrow(/grapheme/);
    const scope = { documentId: 'doc', version: 1, digest: 'd', format: 'docx', blockId: 'p2' };
    for (const type of ['insertImage', 'replaceImage', 'setImageProperties', 'deleteImage']) {
      expect(scopeAuthorizeCommand(scope, 'transact', { type, blockId: 'p2' })).toBe(true);
      expect(scopeAuthorizeCommand(scope, 'transact', { type, blockId: 'p3' })).toBe(false);
    }
    const withImage = engine.apply(original, [insert], assets).document;
    expect(() =>
      engine.apply(withImage, [
        {
          type: 'setImageProperties',
          blockId: 'p2',
          imageId: picture(withImage).imageId,
          widthPt: 0
        }
      ])
    ).toThrow();
  });
  test('passes authorized image bytes through the real bounded Word worker', async () => {
    const host = new ComputeHost({ maxWorkers: 1 });
    try {
      const result = await host.run<{ document: Uint8Array }>({
        operation: 'apply',
        format: 'docx',
        content: source(),
        commands: JSON.stringify([insert]),
        assets: Object.fromEntries(assets)
      });
      expect(picture(result.document!)).toMatchObject({ widthPt: 90, editable: true });
    } finally {
      await host.dispose();
    }
  });

  test('reads only the selected mc:AlternateContent branch and avoids duplicate nested drawings', () => {
    const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
    const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
    const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
    const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const VML = 'urn:schemas-microsoft-com:vml';
    const WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
    const withImage = engine.apply(source(), [insert], assets).document;
    const existingId = picture(withImage).imageId;
    const archive = new OoxmlPackage(withImage);
    const patched = archive.replace(
      'word/document.xml',
      encode(
        `<w:document xmlns:w="${WORD}" xmlns:mc="${MC}" xmlns:a="${DRAWING}" xmlns:wp="${WP}" xmlns:r="${REL}" xmlns:v="${VML}" xmlns:wps="${WPS}"><w:body>` +
          `<w:p><w:r><w:t>前</w:t></w:r><mc:AlternateContent>` +
          `<mc:Choice Requires="wps"><w:drawing><wp:inline><wp:extent cx="1143000" cy="762000"/><wp:docPr id="1" name="ChoiceImg"/><a:graphic><a:graphicData><a:blip r:embed="${existingId}"/><w:txbxContent><w:p><w:r><w:t>文本框内容</w:t></w:r></w:p></w:txbxContent></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice>` +
          `<mc:Fallback><w:pict><v:shape><v:imagedata r:id="${existingId}"/><v:textbox><w:txbxContent><w:p><w:r><w:t>文本框内容</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>` +
          `</mc:AlternateContent><w:r><w:t>后</w:t></w:r></w:p>` +
          `<w:p><mc:AlternateContent><mc:Fallback><w:r><w:t>仅回退</w:t></w:r></mc:Fallback></mc:AlternateContent></w:p>` +
          `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1143000" cy="762000"/><wp:docPr id="2" name="Outer"/><a:graphic><a:graphicData><a:blip r:embed="${existingId}"/><w:pict><v:shape><v:imagedata r:id="${existingId}"/></v:shape></w:pict></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>` +
          `</w:body></w:document>`
      )
    );
    const blocks = engine.inspect(patched).metadata['blocks'] as Array<{
      text: string;
      images?: Array<{ imageId: string; imageIndex: number; alt: string }>;
    }>;
    // Text box content is a nested story, not body text: only the inline runs
    // around the drawing contribute to the paragraph's text.
    expect(blocks[0]!.text).toBe('前后');
    expect(blocks[0]!.images).toHaveLength(1);
    expect(blocks[0]!.images![0]).toMatchObject({
      imageId: existingId,
      imageIndex: 0,
      alt: 'ChoiceImg'
    });
    expect(blocks[1]!.text).toBe('仅回退');
    expect(blocks[2]!.images).toHaveLength(2);
    expect(blocks[2]!.images!.every((img) => img.imageIndex === 0)).toBe(true);
  });

  test('falls back when the first mc:Choice requires an unsupported namespace', () => {
    const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
    // `future:` is declared (so the prefix resolves) but is not a namespace this
    // reader understands; Word's rule is to take the first *supported* Choice.
    const FUTURE = 'http://example.invalid/future-wordml';
    const archive = new OoxmlPackage(engine.create('替代', 'blank').document);
    const patched = archive.replace(
      'word/document.xml',
      encode(
        `<w:document xmlns:w="${WORD}" xmlns:mc="${MC}" xmlns:future="${FUTURE}"><w:body>` +
          `<w:p><mc:AlternateContent>` +
          `<mc:Choice Requires="future"><w:r><w:t>未来文本</w:t></w:r></mc:Choice>` +
          `<mc:Fallback><w:r><w:t>可见文本</w:t></w:r></mc:Fallback>` +
          `</mc:AlternateContent></w:p>` +
          `</w:body></w:document>`
      )
    );
    const blocks = engine.inspect(patched).metadata['blocks'] as Array<{ text: string }>;
    // The unreadable Choice must not blank the paragraph: the fallback text shows.
    expect(blocks[0]!.text).toBe('可见文本');
  });

  test('picks a later mc:Choice when an earlier one requires an unsupported namespace', () => {
    const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
    const FUTURE = 'http://example.invalid/future-wordml';
    const WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
    const archive = new OoxmlPackage(engine.create('替代', 'blank').document);
    const patched = archive.replace(
      'word/document.xml',
      encode(
        `<w:document xmlns:w="${WORD}" xmlns:mc="${MC}" xmlns:future="${FUTURE}" xmlns:wps="${WPS}"><w:body>` +
          `<w:p><mc:AlternateContent>` +
          `<mc:Choice Requires="future"><w:r><w:t>未来文本</w:t></w:r></mc:Choice>` +
          `<mc:Choice Requires="wps"><w:r><w:t>形状文本</w:t></w:r></mc:Choice>` +
          `<mc:Fallback><w:r><w:t>回退文本</w:t></w:r></mc:Fallback>` +
          `</mc:AlternateContent></w:p>` +
          `</w:body></w:document>`
      )
    );
    const blocks = engine.inspect(patched).metadata['blocks'] as Array<{ text: string }>;
    // Skip the unsupported first Choice, take the supported second one.
    expect(blocks[0]!.text).toBe('形状文本');
  });
});
