import { describe, expect, test } from 'vitest';
import { PNG } from 'pngjs';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';
import { OfficeService } from '../../packages/office/src/service.js';
import { ComputeHost } from '../../packages/office/src/worker-host.js';
import { InMemoryDocumentStore } from '@keeco/document';
import { newEntityId, isEntityId } from '@keeco/ids';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const encode = (value: string) => new TextEncoder().encode(value);
const paragraph = (id: number, text: string) =>
  `<w:p w14:paraId="${id.toString(16).padStart(8, '0')}"><w:r><w:t>${text}</w:t></w:r></w:p>`;
const cell = (id: number, text: string, props = '') =>
  `<w:tc><w:tcPr>${props}</w:tcPr>${paragraph(id, text)}</w:tc>`;
function fixture() {
  const png = new PNG({ width: 4, height: 2 });
  png.data.fill(255);
  const image = PNG.sync.write(png);
  const nested = `<w:tbl><w:tblGrid><w:gridCol w:w="1200"/></w:tblGrid><w:tr>${cell(20, '内表原文')}</w:tr></w:tbl>`;
  const table = `<w:tbl><w:tblPr><w:tblW w:w="6000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="1200"/><w:gridCol w:w="1800"/><w:gridCol w:w="3000"/></w:tblGrid>
    <w:tr>${cell(3, '活动安排', '<w:gridSpan w:val="3"/><w:shd w:fill="123456"/>')}</w:tr>
    <w:tr>${cell(4, '时间')}${cell(5, '环节')}${cell(6, '说明')}</w:tr>
    <w:tr>${cell(7, '16:00–16:30', '<w:vMerge w:val="restart"/>')}${cell(8, '签到')}${cell(9, '领取摘录卡')}</w:tr>
    <w:tr>${cell(10, '', '<w:vMerge/>')}${cell(11, '摘录分享')}${cell(12, '分享喜欢的段落')}</w:tr>
    <w:tr>${cell(13, '横向合并', '<w:gridSpan w:val="2"/>')}${cell(14, '逻辑第三列')}</w:tr>
    <w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr><w:tc>${paragraph(15, '外格前文')}${nested}${paragraph(16, '外格后文')}</w:tc>${cell(17, '末格')}</w:tr>
  </w:tbl>`;
  const drawing = `<w:drawing><wp:inline><wp:extent cx="2540000" cy="1270000"/><wp:docPr id="1" name="book" descr="书本示意图"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rIdBook"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;
  const xml = `<w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:r="${REL}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>
    ${paragraph(1, '读书会图文安排')}<w:p w14:paraId="00000002"><w:r><w:t>图前😀</w:t></w:r><w:r>${drawing}</w:r><w:r><w:t>图后说明</w:t></w:r></w:p>${table}${paragraph(30, '图片后说明：请提前准备一段摘录。')}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`;
  return {
    image,
    content: zipFromParts({
      '[Content_Types].xml': encode(
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
      ),
      'word/document.xml': encode(xml),
      'word/_rels/document.xml.rels': encode(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdBook" Type="${REL}/image" Target="media/book.png"/></Relationships>`
      ),
      'word/media/book.png': image,
      'custom/retained.bin': new Uint8Array([1, 2, 3, 4])
    })
  };
}

describe('native Word grid and embedded media', () => {
  test('publishes a bounded owner image preview, pins old images and rejects selected-text expansion', async () => {
    const { content, image } = fixture();
    const host = new ComputeHost({ maxWorkers: 1 });
    const published = new Map<string, Uint8Array>();
    const service = new OfficeService({
      store: new InMemoryDocumentStore(),
      compute: (job, signal) => host.run(job, signal),
      installationAuthorizer: { authorize: async () => true },
      attachments: {
        read: async () => ({ name: '图文表格.docx', content }),
        publish: async (_actor, _key, name, bytes) => {
          const id = newEntityId();
          published.set(id, bytes);
          return { id, name };
        }
      }
    });
    const actor = { tenantId: 'tenant', userId: 'owner' };
    try {
      const opened = (await service.invoke(
        actor,
        'open',
        JSON.stringify({ attachmentId: 'source' }),
        'open'
      )) as {
        documentId: string;
        version: number;
        digest: string;
      };
      const request = {
        documentId: opened.documentId,
        target: { blockId: 'p2', imageId: 'rIdBook' }
      };
      const preview = (await service.invoke(actor, 'render', JSON.stringify(request), '')) as {
        version: number;
        digest: string;
        metadata: Record<string, unknown>;
        preview: { mediaType: string; attachmentId: string; sizeBytes: number };
      };
      expect(preview).toMatchObject({
        version: 1,
        digest: opened.digest,
        preview: { mediaType: 'image/png', sizeBytes: image.length }
      });
      expect(isEntityId(preview.preview.attachmentId)).toBe(true);
      expect(published.get(preview.preview.attachmentId)).toEqual(new Uint8Array(image));
      expect(preview.metadata).not.toHaveProperty('imageBytes');
      await expect(
        service.invokeWithContext(
          {
            actor,
            installationId: 'office',
            turnId: 't',
            callId: 'c',
            source: 'human',
            reviews: [
              {
                documentId: opened.documentId,
                version: 1,
                digest: opened.digest,
                format: 'docx',
                blockId: 'p2'
              }
            ]
          },
          'render',
          JSON.stringify(request),
          ''
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
      await expect(
        service.invoke({ ...actor, userId: 'other' }, 'render', JSON.stringify(request), '')
      ).rejects.toMatchObject({ code: 'not_found' });
      await service.invoke(
        actor,
        'transact',
        JSON.stringify({
          documentId: opened.documentId,
          baseVersion: 1,
          baseDigest: opened.digest,
          commands: [{ type: 'setTextBody', blockId: 'p30', text: '人工接续' }]
        }),
        'human'
      );
      const historical = (await service.invoke(
        actor,
        'render',
        JSON.stringify({ ...request, targetVersion: 1 }),
        ''
      )) as { version: number; digest: string };
      expect(historical).toMatchObject({ version: 1, digest: opened.digest });
      expect(
        await service.invoke(
          actor,
          'inspect',
          JSON.stringify({ documentId: opened.documentId }),
          ''
        )
      ).toMatchObject({ version: 2 });
      const context = {
        actor,
        installationId: 'office',
        turnId: 't',
        callId: 'c',
        source: 'human' as const,
        reviews: [
          {
            documentId: opened.documentId,
            version: 2,
            digest: '',
            format: 'docx' as const,
            blockId: 'p2'
          }
        ]
      };
      const current = (await service.invoke(
        actor,
        'inspect',
        JSON.stringify({ documentId: opened.documentId }),
        ''
      )) as { digest: string };
      context.reviews[0]!.digest = current.digest;
      const capabilities = (await service.invokeWithContext(
        context,
        'capabilities',
        '{}',
        ''
      )) as Record<string, unknown>;
      expect(capabilities).toMatchObject({
        format: 'docx',
        commandSchemas: {
          setRunStyle: {
            properties: {
              start: { type: 'integer' },
              count: { type: 'integer' },
              bold: { type: 'boolean' }
            }
          }
        }
      });
      expect(capabilities).not.toHaveProperty('themes');
      await expect(
        service.invokeWithContext(
          context,
          'transact',
          JSON.stringify({
            documentId: opened.documentId,
            baseVersion: 2,
            baseDigest: current.digest,
            commands: [
              {
                type: 'setTextSegment',
                blockId: 'p1',
                segmentIndex: 0,
                text: 'must not write outside the paragraph'
              }
            ]
          }),
          'wrong-paragraph'
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
      const saved = (await service.invokeWithContext(
        context,
        'transact',
        JSON.stringify({
          documentId: opened.documentId,
          baseVersion: 2,
          baseDigest: current.digest,
          commands: [
            { type: 'setTextSegment', blockId: 'p2', segmentIndex: 1, text: '选段修改并保留图片' }
          ]
        }),
        'scoped-segment'
      )) as { version: number };
      expect(saved.version).toBe(3);
    } finally {
      await service.close();
      await host.dispose();
    }
  });
  test('keeps logical grid addresses, merge anchors and nested table membership', () => {
    const view = new DocxFormatEngine().inspect(fixture().content).metadata;
    const blocks = view['blocks'] as Array<Record<string, unknown>>;
    const table = blocks.find((block) => block['blockId'] === 't1')!;
    expect(table).toMatchObject({ rows: 6, columns: 3, widthPt: 300, gridWidthsPt: [60, 90, 150] });
    expect(table['cells']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 0, column: 0, columnSpan: 3, background: '123456' }),
        expect.objectContaining({ row: 2, column: 0, rowSpan: 2 }),
        expect.objectContaining({ row: 3, column: 0, mergedInto: { row: 2, column: 0 } }),
        expect.objectContaining({
          row: 4,
          column: 2,
          children: [{ type: 'paragraph', blockId: 'p14' }]
        }),
        expect.objectContaining({
          row: 5,
          column: 1,
          children: [
            { type: 'paragraph', blockId: 'p15' },
            { type: 'table', blockId: 't2' },
            { type: 'paragraph', blockId: 'p16' }
          ]
        })
      ])
    );
    expect(blocks.find((block) => block['blockId'] === 't2')).toMatchObject({ parentTable: 't1' });
    expect(blocks.find((block) => block['blockId'] === 'p20')).toMatchObject({
      table: 't2',
      text: '内表原文'
    });
    expect(blocks.filter((block) => block['blockId'] === 'p20')).toHaveLength(1);
  });

  test('text edits preserve native merges, the image, relationships and unrelated package entries', () => {
    const { content } = fixture(),
      engine = new DocxFormatEngine();
    const after = engine.apply(content, [
      { type: 'setTextBody', blockId: 'p9', text: '现场领取两张摘录卡' }
    ]);
    const beforeZip = new OoxmlPackage(content),
      afterZip = new OoxmlPackage(after.document);
    for (const path of [
      'word/media/book.png',
      'word/_rels/document.xml.rels',
      'custom/retained.bin'
    ])
      expect(afterZip.part(path)).toEqual(beforeZip.part(path));
    const xml = new TextDecoder().decode(afterZip.part('word/document.xml'));
    expect(xml).toContain('<w:gridSpan w:val="3"/>');
    expect(xml).toContain('<w:vMerge w:val="restart"/>');
    expect(xml).toContain('<w:vMerge/>');
    expect(xml).toContain('现场领取两张摘录卡');
    expect(xml).toContain('分享喜欢的段落');
    expect(() =>
      engine.apply(content, [{ type: 'setTextBody', blockId: 'p2', text: '不得覆盖图片' }])
    ).toThrow();
  });

  test('reads only the image named in its native paragraph and retains its text offset', () => {
    const { content, image } = fixture(),
      engine = new DocxFormatEngine();
    const blocks = engine.inspect(content).metadata['blocks'] as Array<Record<string, unknown>>;
    expect(blocks.find((block) => block['blockId'] === 'p2')).toMatchObject({
      text: '图前😀图后说明',
      editable: true,
      textSegments: ['图前😀', '图后说明'],
      images: [
        {
          imageId: 'rIdBook',
          textOffset: 3,
          widthPt: 200,
          heightPt: 100,
          alt: '书本示意图',
          previewable: true
        }
      ]
    });
    const preview = engine.render(content, JSON.stringify({ blockId: 'p2', imageId: 'rIdBook' }));
    expect(preview['imageMediaType']).toBe('image/png');
    expect(preview['imageBytes']).toEqual(new Uint8Array(image));
    expect(() =>
      engine.render(content, JSON.stringify({ blockId: 'p1', imageId: 'rIdBook' }))
    ).toThrow();
    expect(() =>
      engine.render(
        content,
        JSON.stringify({ blockId: 'p2', imageId: 'rIdBook', path: '/etc/passwd' })
      )
    ).toThrow();
  });

  test('edits both native text regions atomically while preserving every drawing and package resource', () => {
    const { content } = fixture(),
      engine = new DocxFormatEngine();
    const after = engine.apply(content, [
      { type: 'setTextSegment', blockId: 'p2', segmentIndex: 0, text: '人工图前😀' },
      { type: 'setTextSegment', blockId: 'p2', segmentIndex: 1, text: 'Agent 图后说明' }
    ]);
    const original = new OoxmlPackage(content),
      saved = new OoxmlPackage(after.document);
    for (const path of original.names().filter((path) => path !== 'word/document.xml'))
      expect(saved.part(path)).toEqual(original.part(path));
    const imageMarkup = /<w:drawing>[\s\S]*?<\/w:drawing>/;
    expect(Buffer.from(saved.part('word/document.xml')).toString().match(imageMarkup)?.[0]).toBe(
      Buffer.from(original.part('word/document.xml')).toString().match(imageMarkup)?.[0]
    );
    expect(
      (after.metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 'p2'
      )
    ).toMatchObject({
      text: '人工图前😀Agent 图后说明',
      textSegments: ['人工图前😀', 'Agent 图后说明'],
      images: [expect.objectContaining({ textOffset: 5 })]
    });
    const ranged = engine.apply(after.document, [
      { type: 'replaceTextRange', blockId: 'p2', start: 5, count: 6, text: '新' }
    ]);
    expect(
      (ranged.metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 'p2'
      )?.['textSegments']
    ).toEqual(['人工图前😀', '新图后说明']);
  });

  test('handles empty text on either side of a picture inside the same native run', () => {
    const { content } = fixture(),
      engine = new DocxFormatEngine(),
      zip = new OoxmlPackage(content);
    const xml = Buffer.from(zip.part('word/document.xml')).toString();
    const picture = xml.match(/<w:drawing>[\s\S]*?<\/w:drawing>/)![0];
    const pure = zip.replace(
      'word/document.xml',
      encode(
        xml.replace(
          /<w:p w14:paraId="00000002">[\s\S]*?<\/w:p>/,
          `<w:p w14:paraId="00000002"><w:r>${picture}</w:r></w:p>`
        )
      )
    );
    const saved = engine.apply(pure, [
      { type: 'setTextSegment', blockId: 'p2', segmentIndex: 0, text: '前' },
      { type: 'setTextSegment', blockId: 'p2', segmentIndex: 1, text: '后' },
      { type: 'setTextSegment', blockId: 'p2', segmentIndex: 0, text: '' },
      { type: 'setTextSegment', blockId: 'p2', segmentIndex: 1, text: '' },
      { type: 'setTextSegment', blockId: 'p2', segmentIndex: 0, text: '重新图前' },
      { type: 'setTextSegment', blockId: 'p2', segmentIndex: 1, text: '重新图后' }
    ]);
    expect(
      (saved.metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 'p2'
      )
    ).toMatchObject({
      textSegments: ['重新图前', '重新图后'],
      images: [expect.objectContaining({ textOffset: 4 })]
    });
    const native = Buffer.from(
      new OoxmlPackage(saved.document).part('word/document.xml')
    ).toString();
    expect(native).toContain(picture);
    expect(native).toContain(`重新图前</w:t>${picture}<w:t xml:space="preserve">重新图后`);
  });

  test('styles a Unicode text range after an image without changing the image or the text before it', () => {
    const { content } = fixture(),
      engine = new DocxFormatEngine();
    const saved = engine.apply(content, [
      {
        type: 'setTextSegment',
        blockId: 'p2',
        segmentIndex: 1,
        text: '图后说明：请准备两段摘录，并注明页码。'
      },
      { type: 'setRunStyle', blockId: 'p2', start: 11, count: 4, bold: true }
    ]);
    const block = (saved.metadata['blocks'] as Array<Record<string, unknown>>).find(
      (block) => block['blockId'] === 'p2'
    )!;
    expect(block['textSegments']).toEqual(['图前😀', '图后说明：请准备两段摘录，并注明页码。']);
    expect(block['runs']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: '两段摘录',
          format: expect.objectContaining({ bold: true })
        })
      ])
    );
    expect(new OoxmlPackage(saved.document).part('word/media/book.png')).toEqual(
      new OoxmlPackage(content).part('word/media/book.png')
    );
    expect(() =>
      engine.apply(content, [
        { type: 'setRunStyle', blockId: 'p2', startCharacter: 11, endCharacter: 15, bold: true }
      ])
    ).toThrow(/For a partial selection provide start, count and expectedText/);
  });

  test('bulk replacement edits separate text regions but refuses an ambiguous match across an image', () => {
    const { content } = fixture(),
      engine = new DocxFormatEngine();
    const saved = engine.apply(content, [
      {
        type: 'replaceAllText',
        find: '图',
        replacement: '书图',
        expectedMatches: 2,
        blockIds: ['p2']
      }
    ]);
    expect(
      (saved.metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 'p2'
      )?.['textSegments']
    ).toEqual(['书图前😀', '书图后说明']);
    expect(engine.search(content, '😀图后', 'p2').metadata).toMatchObject({
      textSearch: { replaceable: false }
    });
    expect(() =>
      engine.apply(content, [
        { type: 'replaceTextRange', blockId: 'p2', start: 2, count: 2, text: '不要扁平化图片' }
      ])
    ).toThrow(/crosses a picture/);
    expect(() =>
      engine.apply(content, [
        {
          type: 'replaceAllText',
          find: '😀图后',
          replacement: '错误',
          expectedMatches: 1,
          blockIds: ['p2']
        }
      ])
    ).toThrow();
    expect(() =>
      engine.apply(content, [
        { type: 'setTextSegment', blockId: 'p2', segmentIndex: 2, text: '错误' }
      ])
    ).toThrow();
  });

  test('never follows external image relationships or exposes their URL in a view', () => {
    const engine = new DocxFormatEngine(),
      { content } = fixture(),
      zip = new OoxmlPackage(content);
    const rels = new TextDecoder().decode(zip.part('word/_rels/document.xml.rels'));
    const external = zip.replace(
      'word/_rels/document.xml.rels',
      encode(
        rels.replace(
          'Target="media/book.png"',
          'Target="https://example.test/private.png" TargetMode="External"'
        )
      )
    );
    const view = engine.inspect(external).metadata;
    expect(JSON.stringify(view)).not.toContain('https://');
    expect(JSON.stringify(view)).toContain('"reason":"external"');
    expect(() =>
      engine.render(external, JSON.stringify({ blockId: 'p2', imageId: 'rIdBook' }))
    ).toThrow();
  });
});

test('clears text beside an inline picture without changing media or neighbouring text', () => {
  const engine = new DocxFormatEngine();
  const { content } = fixture();
  const formatted = engine.apply(content, [
    { type: 'setRunStyle', blockId: 'p2', bold: true, textColor: '#FF0000' }
  ]);
  const cleared = engine.apply(formatted.document, [
    { type: 'setRunStyle', blockId: 'p2', start: 3, count: 4, clearFormatting: true }
  ]);
  expect(cleared.metadata['blocks']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: 'p2',
        text: '图前😀图后说明',
        textSegments: ['图前😀', '图后说明'],
        runs: [
          { text: '图前😀', format: { bold: true, textColor: '#FF0000' } },
          { text: '图后说明', format: {} }
        ]
      })
    ])
  );
  const before = new OoxmlPackage(formatted.document),
    after = new OoxmlPackage(cleared.document);
  expect(after.part('word/media/book.png')).toEqual(before.part('word/media/book.png'));
  expect(after.part('word/_rels/document.xml.rels')).toEqual(
    before.part('word/_rels/document.xml.rels')
  );
  const xml = (archive: OoxmlPackage) =>
    new TextDecoder().decode(archive.part('word/document.xml'));
  expect(xml(after).match(/<w:drawing>[\s\S]*?<\/w:drawing>/)?.[0]).toBe(
    xml(before).match(/<w:drawing>[\s\S]*?<\/w:drawing>/)?.[0]
  );
});
