import { describe, expect, test } from 'vitest';
import { FORMATS } from '../../packages/plugins/src/modules/office/service/src/formats.js';
import { PdfFormatEngine } from '../../packages/plugins/src/modules/office/service/src/pdf-format.js';
import { ComputeHost } from '../../packages/plugins/src/modules/office/service/src/worker-host.js';
import { documentDigest, InMemoryDocumentStore } from '../../packages/document/src/index.js';
import { OfficeService } from '../../packages/plugins/src/modules/office/service/src/service.js';
import {
  PDFDocument,
  PDFName,
  PDFArray,
  PDFRawStream,
  PDFString,
  PDFDict,
  PDFNumber,
  type PDFRef
} from 'pdf-lib';
import { createHash } from 'node:crypto';
import { isEntityId } from '@keeco/ids';
import {
  resolvePdfReviewTarget,
  parsePdfInspectTarget,
  reviewScopeValid,
  scopesAuthorize,
  type ReviewScope
} from '../../packages/plugins/src/modules/office/service/src/review-scope.js';

function pdfFixture(pageCount = 1, lastPageExtra = ''): Uint8Array {
  const fontId = pageCount * 2 + 3;
  const pages = Array.from({ length: pageCount }, (_, index) => 3 + index * 2);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`
  ];
  for (let index = 0; index < pageCount; index += 1) {
    const text = `BT /F1 12 Tf 20 50 Td (${index === 0 ? 'Hello PDF' : 'Secret page'}) Tj ET${lastPageExtra && index === pageCount - 1 ? `\nBT /F1 12 Tf 130 50 Td (${lastPageExtra}) Tj ET` : ''}`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents ${pages[index]! + 1} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`,
      `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`
    );
  }
  objects.push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Title (PDF fixture) >>'
  );
  let source = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, body] of objects.entries()) {
    offsets.push(Buffer.byteLength(source));
    source += `${index + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xref = Buffer.byteLength(source);
  source += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) source += `${String(offset).padStart(10, '0')} 00000 n \n`;
  source += `trailer\n<< /Size ${offsets.length} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(source, 'ascii');
}

describe('PDF format groundwork', () => {
  test('reads exact Unicode character spans without surrounding text, notes, or other pages', async () => {
    const engine = new PdfFormatEngine();
    const source = pdfFixture(2, 'outside');
    const result = await engine.inspect(source, { page: 2, startCharacter: 1, endCharacter: 6 });
    expect(result.metadata).toMatchObject({
      partial: true,
      textExtraction: 'pdfjsCharactersV1',
      pages: [{ page: 2, text: 'ecret', startCharacter: 1, endCharacter: 6, annotations: [] }]
    });
    expect(JSON.stringify(result.metadata)).not.toContain('Secret page');
    expect(JSON.stringify(result.metadata)).not.toContain('outside');
    expect(JSON.stringify(result.metadata)).not.toContain('Hello PDF');
    await expect(
      engine.inspect(source, { page: 2, startCharacter: 0, endCharacter: 999 })
    ).rejects.toMatchObject({ code: 'operationInvalid' });

    const doc = await PDFDocument.load(pdfFixture());
    const fonts = doc.getPage(0).node.Resources()!.lookup(PDFName.of('Font'), PDFDict);
    const font = fonts.lookup(PDFName.of('F1'), PDFDict);
    const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /UnicodeTest def\n/CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n1 beginbfchar\n<48> <D83DDE00>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
    font.set(PDFName.of('ToUnicode'), doc.context.register(doc.context.stream(cmap)));
    const unicode = await engine.inspect(await doc.save(), {
      page: 1,
      startCharacter: 0,
      endCharacter: 1
    });
    expect(unicode.metadata).toMatchObject({ pages: [{ text: '😀' }] });
  });

  test('validates and narrows sealed PDF character grants without granting page mutation', () => {
    const scope: ReviewScope = {
      documentId: 'pdf',
      version: 1,
      digest: 'a'.repeat(64),
      format: 'pdf',
      page: 2,
      startCharacter: 1,
      endCharacter: 6
    };
    expect(reviewScopeValid(scope)).toBe(true);
    expect(resolvePdfReviewTarget([scope], 'pdf', undefined)).toEqual({
      page: 2,
      startCharacter: 1,
      endCharacter: 6
    });
    expect(
      resolvePdfReviewTarget([scope], 'pdf', { page: 2, startCharacter: 2, endCharacter: 4 })
    ).toEqual({ page: 2, startCharacter: 2, endCharacter: 4 });
    for (const target of [
      { page: 2 },
      { page: 1, startCharacter: 1, endCharacter: 6 },
      { page: 2, startCharacter: 0, endCharacter: 6 },
      { page: 2, startCharacter: 1, endCharacter: 7 },
      { page: 2, annotationId: '1R' }
    ])
      expect(resolvePdfReviewTarget([scope], 'pdf', target)).toBeUndefined();
    for (const target of [
      { page: 2, startCharacter: 1 },
      { page: 2, endCharacter: 6 },
      { page: 2, startCharacter: -1, endCharacter: 6 },
      { page: 2, startCharacter: 1, endCharacter: 1 },
      { page: 2, startCharacter: 0.5, endCharacter: 6 },
      { page: 2, startCharacter: 1, endCharacter: 6, annotationId: '1R' },
      {
        page: 2,
        startCharacter: 1,
        endCharacter: 6,
        region: {
          coordinateSpace: 'displayedCropPageTopLeftPt',
          xMinPt: 0,
          yMinPt: 0,
          xMaxPt: 10,
          yMaxPt: 10
        }
      }
    ])
      expect(parsePdfInspectTarget(target)).toBeUndefined();
    expect(reviewScopeValid({ ...scope, page: 0 })).toBe(false);
    expect(reviewScopeValid({ ...scope, annotationId: '1R' })).toBe(false);
    for (const type of [
      'addPdfNote',
      'setPdfNote',
      'removePdfNote',
      'rotatePdfPage',
      'deletePdfPage',
      'insertPdfPage'
    ]) {
      for (const operation of ['transact', 'propose'])
        expect(scopesAuthorize([scope], 'pdf', operation, [{ type, page: 2 }])).toBe(false);
    }
    expect(scopesAuthorize([scope], 'pdf', 'render', [])).toBe(false);
  });
  test('permits only the sealed PDF page or note and rejects stale or region edit scopes', async () => {
    const host = new ComputeHost({ maxWorkers: 1 }),
      service = new OfficeService({
        store: new InMemoryDocumentStore(),
        compute: (job, signal) => host.run(job, signal),
        installationAuthorizer: { authorize: async () => true },
        attachments: {
          read: async () => ({ name: 'scope.pdf', content: pdfFixture(2) }),
          publish: async (_actor, id, name) => ({ id, name })
        }
      });
    const actor = { tenantId: 'tenant', userId: 'owner' };
    try {
      const opened = (await service.invoke(
        actor,
        'open',
        JSON.stringify({ attachmentId: 'source' }),
        'scope-open'
      )) as { documentId: string; version: number; digest: string };
      const scope: ReviewScope = { ...opened, format: 'pdf', page: 2 };
      const write = (review: ReviewScope, command: unknown, key: string) =>
        service.invokeWithReviews(
          { actor, installationId: 'test', source: 'human', callId: key, turnId: key },
          [review],
          'transact',
          JSON.stringify({
            documentId: opened.documentId,
            baseVersion: review.version,
            baseDigest: review.digest,
            commands: [command]
          }),
          key
        );
      await expect(
        write(
          scope,
          { type: 'addPdfNote', page: 1, xPt: 20, yPt: 20, text: 'outside' },
          'other-page'
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
      await expect(
        write(
          {
            ...scope,
            region: {
              coordinateSpace: 'displayedCropPageTopLeftPt',
              xMinPt: 0,
              yMinPt: 0,
              xMaxPt: 100,
              yMaxPt: 50
            }
          },
          { type: 'addPdfNote', page: 2, xPt: 20, yPt: 20, text: 'region' },
          'region'
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
      const saved = (await write(
        scope,
        { type: 'addPdfNote', page: 2, xPt: 170, yPt: 80, text: 'selected page' },
        'page-note'
      )) as {
        version: number;
        digest: string;
        metadata: { pages: { annotations: { annotationId: string }[] }[] };
      };
      expect(saved.version).toBe(2);
      await expect(
        write(scope, { type: 'addPdfNote', page: 2, xPt: 40, yPt: 40, text: 'stale' }, 'stale')
      ).rejects.toMatchObject({ code: 'version_conflict' });
      await expect(
        service.invokeWithReviews(
          {
            actor,
            installationId: 'test',
            source: 'human',
            callId: 'forged-new-base',
            turnId: 'forged-new-base'
          },
          [scope],
          'transact',
          JSON.stringify({
            documentId: opened.documentId,
            baseVersion: saved.version,
            baseDigest: saved.digest,
            commands: [
              {
                type: 'addPdfNote',
                page: 2,
                xPt: 30,
                yPt: 30,
                text: 'cannot refresh a sealed grant'
              }
            ]
          }),
          'forged-new-base'
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
      const id = saved.metadata.pages[1]!.annotations[0]!.annotationId;
      const noteScope = {
        ...scope,
        version: saved.version,
        digest: saved.digest,
        annotationId: id
      };
      await expect(
        write(
          noteScope,
          { type: 'addPdfNote', page: 2, xPt: 50, yPt: 50, text: 'another note' },
          'another-note'
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
      const edited = (await write(
        noteScope,
        { type: 'setPdfNote', page: 2, annotationId: id, text: 'selected note' },
        'edit-note'
      )) as { version: number };
      expect(edited.version).toBe(3);
    } finally {
      await service.close();
      await host.dispose();
    }
  });
  test('round-trips native Unicode notes and rotation while keeping all page content streams intact', async () => {
    const engine = new PdfFormatEngine(),
      source = pdfFixture(2);
    const streams = async (content: Uint8Array) => {
      const doc = await PDFDocument.load(content, { updateMetadata: false });
      return doc.getPages().map((page) => {
        const object = page.node.get(PDFName.of('Contents'));
        const refs = object instanceof PDFArray ? object.asArray() : [object];
        return refs.map((ref) => {
          const stream = doc.context.lookup(ref);
          if (!(stream instanceof PDFRawStream)) throw new Error('missing stream');
          return createHash('sha256').update(stream.getContents()).digest('hex');
        });
      });
    };
    const baseline = await streams(source);
    const added = await engine.apply(source, [
      {
        type: 'addPdfNote',
        page: 2,
        xPt: 195,
        yPt: 95,
        text: '中文便签：请带一本书。',
        clientRef: 'draft'
      }
    ]);
    expect(await streams(added.document)).toEqual(baseline);
    const pages = added.metadata['pages'] as {
      annotations: { annotationId: string; text: string; rect: number[] }[];
    }[];
    expect(pages[0]!.annotations).toEqual([]);
    expect(pages[1]!.annotations).toMatchObject([
      { text: '中文便签：请带一本书。', rect: [178, 78, 200, 100] }
    ]);
    const id = pages[1]!.annotations[0]!.annotationId;
    const native = await PDFDocument.load(added.document, { updateMetadata: false });
    const note = native.context.lookup(native.getPage(1).node.Annots()!.get(0))!;
    expect(isEntityId((note as PDFDict).lookup(PDFName.of('NM'), PDFString).decodeText())).toBe(
      true
    );
    const updated = await engine.apply(added.document, [
      { type: 'setPdfNote', page: 2, annotationId: id, text: 'Agent 更新后的便签' },
      { type: 'rotatePdfPage', page: 2, degrees: 90 }
    ]);
    expect(await streams(updated.document)).toEqual(baseline);
    expect(updated.metadata['pages']).toMatchObject([
      { rotation: 0 },
      { rotation: 90, annotations: [{ annotationId: id, text: 'Agent 更新后的便签' }] }
    ]);
    const removed = await engine.apply(updated.document, [
      { type: 'removePdfNote', page: 2, annotationId: id }
    ]);
    expect(removed.metadata['pages']).toMatchObject([{ annotations: [] }, { annotations: [] }]);
    expect(await streams(removed.document)).toEqual(baseline);
    await expect(
      engine.apply(source, [{ type: 'addPdfNote', page: 2, xPt: -1, yPt: 20, text: 'outside' }])
    ).rejects.toMatchObject({ code: 'operationInvalid' });
    await expect(
      engine.apply(added.document, [
        { type: 'setPdfNote', page: 1, annotationId: id, text: 'wrong page' }
      ])
    ).rejects.toMatchObject({ code: 'targetMissing' });
  });

  test('deletes a PDF page while keeping the remaining page streams intact and refusing the last page', async () => {
    const engine = new PdfFormatEngine(),
      source = pdfFixture(2);
    const deleted = await engine.apply(source, [{ type: 'deletePdfPage', page: 1 }]);
    expect(deleted.metadata).toMatchObject({ pageCount: 1, pageStructureEditable: true });
    expect((deleted.metadata['pages'] as unknown[]).length).toBe(1);
    // The surviving page is the former second page; its content stream is untouched.
    expect(deleted.metadata['text']).toContain('Secret page');
    expect(deleted.metadata['text']).not.toContain('Hello PDF');
    const native = await PDFDocument.load(deleted.document, { updateMetadata: false });
    expect(native.getPageCount()).toBe(1);
    await expect(
      engine.apply(deleted.document, [{ type: 'deletePdfPage', page: 1 }])
    ).rejects.toMatchObject({ code: 'operationUnsupported' });
    await expect(engine.apply(source, [{ type: 'deletePdfPage', page: 3 }])).rejects.toMatchObject({
      code: 'targetMissing'
    });
  });

  test('inserts a blank page after the referenced page at the same size while leaving existing pages intact', async () => {
    const engine = new PdfFormatEngine(),
      source = pdfFixture(2);
    const inserted = await engine.apply(source, [{ type: 'insertPdfPage', page: 1 }]);
    expect(inserted.metadata).toMatchObject({ pageCount: 3, pageStructureEditable: true });
    const pages = inserted.metadata['pages'] as {
      page: number;
      widthPt: number;
      heightPt: number;
    }[];
    expect(pages.map((page) => page.page)).toEqual([1, 2, 3]);
    // The blank page inherits the anchor page's crop size (200×100 pt in the fixture).
    expect(pages[1]).toMatchObject({ widthPt: 200, heightPt: 100 });
    const native = await PDFDocument.load(inserted.document, { updateMetadata: false });
    expect(native.getPageCount()).toBe(3);
    // The original first page's content survives; the new blank page has no text.
    expect(inserted.metadata['text']).toContain('Hello PDF');
    await expect(engine.apply(source, [{ type: 'insertPdfPage', page: 3 }])).rejects.toMatchObject({
      code: 'targetMissing'
    });
  });

  test('keeps signature-bearing and locked note dictionaries read-only', async () => {
    const doc = await PDFDocument.load(pdfFixture(), { updateMetadata: false });
    doc.context.register(
      doc.context.obj({ Type: 'Sig', ByteRange: [0, 0, 0, 0], Contents: PDFName.of('placeholder') })
    );
    const source = await doc.save();
    const engine = new PdfFormatEngine();
    expect((await engine.inspect(source)).metadata).toMatchObject({
      editable: false,
      readOnlyCode: 'signed'
    });
    await expect(
      engine.apply(source, [{ type: 'rotatePdfPage', page: 1, degrees: 90 }])
    ).rejects.toMatchObject({ code: 'operationUnsupported' });
    const direct = await PDFDocument.load(pdfFixture(), { updateMetadata: false });
    direct.catalog.set(
      PDFName.of('Perms'),
      direct.context.obj({
        DocMDP: { Type: 'Sig', ByteRange: [0, 0, 0, 0] }
      })
    );
    expect((await engine.inspect(await direct.save())).metadata).toMatchObject({
      editable: false,
      readOnlyCode: 'signed'
    });
    const added = await engine.apply(pdfFixture(), [
      { type: 'addPdfNote', page: 1, xPt: 20, yPt: 20, text: 'locked' }
    ]);
    const locked = await PDFDocument.load(added.document, { updateMetadata: false });
    const note = locked.context.lookup(
      locked.getPage(0).node.Annots()!.get(0)
    ) as import('pdf-lib').PDFDict;
    note.set(PDFName.of('F'), locked.context.obj(64));
    const bytes = await locked.save();
    const inspected = (await engine.inspect(bytes)).metadata['pages'] as {
      annotations: { annotationId: string; editable: boolean }[];
    }[];
    expect(inspected[0]!.annotations[0]!.editable).toBe(false);
    await expect(
      engine.apply(bytes, [
        { type: 'removePdfNote', page: 1, annotationId: inspected[0]!.annotations[0]!.annotationId }
      ])
    ).rejects.toMatchObject({ code: 'operationUnsupported' });
  });
  test('inspects pages and text without rewriting original bytes', async () => {
    const source = pdfFixture();
    const engine = new PdfFormatEngine();
    const inspected = await engine.inspect(source);
    expect(inspected.document).toBe(source);
    expect(inspected.metadata).toMatchObject({
      kind: 'pdf',
      title: 'PDF fixture',
      pageCount: 1,
      editable: true,
      textExtraction: 'pdfjs',
      textTruncated: false,
      pages: [
        {
          page: 1,
          widthPt: 200,
          heightPt: 100,
          displayWidthPt: 200,
          displayHeightPt: 100,
          annotations: []
        }
      ]
    });
    expect(inspected.metadata['text']).toContain('Hello PDF');
    expect((await engine.export(source)).document).toBe(source);
    expect((await engine.render(source)).pdfBytes).toBe(source);
  });

  test('rejects malformed input and advertises only mounted PDF mutations', async () => {
    const engine = new PdfFormatEngine();
    await expect(engine.inspect(Buffer.from('%PDF-invalid'))).rejects.toMatchObject({
      code: 'packageInvalid'
    });
    await expect(
      engine.apply(pdfFixture(), [{ type: 'deletePdfPage', page: 1 }])
    ).rejects.toMatchObject({ code: 'operationUnsupported' });
    expect(FORMATS.pdf).toMatchObject({
      available: true,
      editable: true,
      creatable: false,
      composable: false
    });
    expect(engine.capabilities()).toMatchObject({
      editable: true,
      commands: [
        'addPdfNote',
        'setPdfNote',
        'removePdfNote',
        'rotatePdfPage',
        'deletePdfPage',
        'insertPdfPage'
      ]
    });
  });

  test('edits PDF notes through the document transaction, replay and version authority', async () => {
    const source = pdfFixture(2);
    const host = new ComputeHost({ maxWorkers: 1 });
    const service = new OfficeService({
      store: new InMemoryDocumentStore(),
      compute: (job, signal) => host.run(job, signal),
      attachments: {
        read: async () => ({ name: 'source.pdf', content: source }),
        publish: async (_actor, id, name) => ({ id, name })
      },
      installationAuthorizer: { authorize: async () => true }
    });
    const actor = { tenantId: 'tenant', userId: 'alice' };
    try {
      const opened = (await service.invoke(
        actor,
        'open',
        JSON.stringify({ attachmentId: 'source' }),
        'open-pdf'
      )) as { documentId: string; version: number; digest: string; metadata: unknown };
      expect(opened.metadata).toMatchObject({
        pageCount: 2,
        editable: true,
        text: expect.stringContaining('Hello PDF')
      });
      const rendered = (await service.invoke(
        actor,
        'render',
        JSON.stringify({ documentId: opened.documentId }),
        ''
      )) as { metadata: { pdfBytes: Uint8Array } };
      expect(Buffer.from(rendered.metadata.pdfBytes)).toEqual(Buffer.from(source));
      const write = {
        documentId: opened.documentId,
        baseVersion: opened.version,
        baseDigest: opened.digest,
        commands: [
          {
            type: 'addPdfNote',
            page: 2,
            xPt: 170,
            yPt: 80,
            text: '请核对摘录',
            clientRef: 'draft-note'
          }
        ]
      };
      await expect(
        service.invoke(
          actor,
          'transact',
          JSON.stringify({ documentId: opened.documentId, commands: write.commands }),
          'missing-base'
        )
      ).rejects.toMatchObject({ code: 'version_conflict' });
      const saved = (await service.invoke(
        actor,
        'transact',
        JSON.stringify(write),
        'saved-pdf-note'
      )) as { version: number; digest: string; metadata: { createdPdfNotes: unknown[] } };
      expect(saved.version).toBe(2);
      expect(saved.metadata.createdPdfNotes).toHaveLength(1);
      expect(
        await service.invoke(actor, 'transact', JSON.stringify(write), 'saved-pdf-note')
      ).toEqual(saved);
      await expect(
        service.invoke(actor, 'transact', JSON.stringify(write), 'stale-base')
      ).rejects.toMatchObject({ code: 'version_conflict' });
      await expect(
        service.invoke(
          actor,
          'undo',
          JSON.stringify({
            documentId: opened.documentId,
            baseVersion: 1,
            baseDigest: opened.digest
          }),
          'stale-undo'
        )
      ).rejects.toMatchObject({ code: 'version_conflict' });
      await expect(
        service.invoke(
          actor,
          'create',
          JSON.stringify({ title: 'new', format: 'pdf' }),
          'create-pdf'
        )
      ).rejects.toBeTruthy();
      await expect(
        service.invoke(
          actor,
          'transact',
          JSON.stringify({
            documentId: opened.documentId,
            baseVersion: saved.version,
            baseDigest: saved.digest,
            commands: JSON.stringify([
              { type: 'addPdfNote', page: 1, xPt: 10, yPt: 10, text: 'must not commit' },
              { type: 'deletePdfPage', page: 99 }
            ])
          }),
          'edit-pdf'
        )
      ).rejects.toBeTruthy();
      expect(
        await service.invoke(
          actor,
          'inspect',
          JSON.stringify({ documentId: opened.documentId }),
          ''
        )
      ).toMatchObject({ version: 2, digest: saved.digest });
    } finally {
      await service.close();
      await host.dispose();
    }
  });

  test('runs the asynchronous PDF reader inside the bounded compute host', async () => {
    const host = new ComputeHost({ maxWorkers: 1 });
    try {
      const source = pdfFixture();
      const inspected = await host.run<{
        document: Uint8Array;
        metadata: { kind: string; pageCount: number; text: string };
      }>({ operation: 'inspect', format: 'pdf', content: source });
      expect(inspected.metadata).toMatchObject({
        kind: 'pdf',
        pageCount: 1,
        text: 'Hello PDF'
      });
      expect(Buffer.from(inspected.document)).toEqual(source);
      const rendered = await host.run<{ metadata: { pdfBytes: Uint8Array } }>({
        operation: 'render',
        format: 'pdf',
        content: source
      });
      expect(Buffer.from(rendered.metadata.pdfBytes)).toEqual(source);
    } finally {
      await host.dispose();
    }
  });

  test('a selected page never includes document-wide text or other pages', async () => {
    const source = pdfFixture(2);
    const engine = new PdfFormatEngine();
    const selected = await engine.inspect(source, { page: 2 });
    expect(selected.metadata).toMatchObject({
      partial: true,
      target: { page: 2 },
      pageCount: 2,
      pages: [{ page: 2, text: 'Secret page' }]
    });
    expect(selected.metadata).not.toHaveProperty('text');
    expect(JSON.stringify(selected.metadata)).not.toContain('Hello PDF');
    const region = await engine.inspect(source, {
      page: 2,
      region: {
        coordinateSpace: 'displayedCropPageTopLeftPt',
        xMinPt: 0,
        yMinPt: 0,
        xMaxPt: 100,
        yMaxPt: 50
      }
    });
    expect(region.metadata).toMatchObject({
      textExtraction: 'unavailable',
      pages: [{ page: 2, text: '', textPositionStatus: 'unavailable', annotations: [] }]
    });
    expect(JSON.stringify(region.metadata)).not.toContain('Secret page');
    await expect(engine.inspect(source, { page: 3 })).rejects.toMatchObject({
      code: 'targetMissing'
    });
    await expect(
      engine.inspect(source, { page: 1, annotationId: 'missing' })
    ).rejects.toMatchObject({ code: 'targetMissing' });
  });

  test('a sealed PDF region returns only wholly contained positioned text', async () => {
    const source = pdfFixture(2, 'Other');
    const engine = new PdfFormatEngine();
    const inside = await engine.inspect(source, {
      page: 2,
      region: {
        coordinateSpace: 'displayedCropPageTopLeftPt',
        xMinPt: 10,
        yMinPt: 30,
        xMaxPt: 110,
        yMaxPt: 70
      }
    });
    expect(inside.metadata).toMatchObject({
      partial: true,
      textExtraction: 'pdfjsRegion',
      pages: [{ page: 2, text: 'Secret page', textPositionStatus: 'partial' }]
    });
    expect(JSON.stringify(inside.metadata)).not.toContain('Hello PDF');
    expect(JSON.stringify(inside.metadata)).not.toContain('Other');
    const outside = await engine.inspect(source, {
      page: 2,
      region: {
        coordinateSpace: 'displayedCropPageTopLeftPt',
        xMinPt: 110,
        yMinPt: 30,
        xMaxPt: 190,
        yMaxPt: 70
      }
    });
    expect(outside.metadata).toMatchObject({ pages: [{ page: 2, text: 'Other' }] });
    expect(JSON.stringify(outside.metadata)).not.toContain('Secret page');
    const clipped = await engine.inspect(source, {
      page: 2,
      region: {
        coordinateSpace: 'displayedCropPageTopLeftPt',
        xMinPt: 10,
        yMinPt: 30,
        xMaxPt: 45,
        yMaxPt: 70
      }
    });
    expect(clipped.metadata).toMatchObject({
      pages: [{ page: 2, text: '', textPositionStatus: 'partial' }]
    });
    expect(JSON.stringify(clipped.metadata)).not.toContain('Secret page');
  });

  test('a PDF review scope derives a narrow target and rejects wider reads', async () => {
    const source = Buffer.from(pdfFixture(2));
    const store = new InMemoryDocumentStore();
    const documentId = 'office-pdf-review';
    const digest = documentDigest(source);
    const actor = { tenantId: 'tenant', userId: 'alice' };
    await store.insertRevision(actor, {
      id: documentId,
      version: 1,
      content: source,
      digest,
      format: 'pdf',
      sourceName: 'review.pdf'
    });
    const scope: ReviewScope = {
      documentId,
      version: 1,
      digest,
      format: 'pdf',
      page: 2
    };
    expect(resolvePdfReviewTarget([scope], documentId, undefined)).toEqual({ page: 2 });
    expect(resolvePdfReviewTarget([scope], documentId, { page: 1 })).toBeUndefined();
    expect(
      resolvePdfReviewTarget([scope], documentId, { page: 2, unexpected: true })
    ).toBeUndefined();
    const host = new ComputeHost({ maxWorkers: 1 });
    const service = new OfficeService({
      store,
      compute: (job, signal) => host.run(job, signal),
      attachments: {
        async read() {
          throw new Error('not needed');
        },
        async publish() {
          throw new Error('not needed');
        }
      },
      installationAuthorizer: { authorize: async () => true }
    });
    const context = {
      actor,
      installationId: 'install-1',
      callId: 'call-1',
      turnId: 'turn-1',
      source: 'model' as const,
      reviews: [scope]
    };
    try {
      const selected = (await service.invokeWithContext(
        context,
        'inspect',
        JSON.stringify({ documentId }),
        ''
      )) as { metadata: Record<string, unknown> };
      expect(selected.metadata).toMatchObject({
        partial: true,
        target: { page: 2 },
        pages: [{ page: 2, text: 'Secret page' }]
      });
      expect(JSON.stringify(selected.metadata)).not.toContain('Hello PDF');
      const textScope = { ...scope, startCharacter: 1, endCharacter: 6 };
      const textContext = { ...context, reviews: [textScope] };
      const textRead = await service.invokeWithContext(
        textContext,
        'inspect',
        JSON.stringify({ documentId }),
        ''
      );
      expect(textRead).toMatchObject({
        metadata: {
          textExtraction: 'pdfjsCharactersV1',
          pages: [{ page: 2, text: 'ecret', annotations: [] }]
        }
      });
      expect(JSON.stringify(textRead)).not.toContain('Secret page');
      for (const target of [
        { page: 2 },
        { page: 1 },
        { page: 2, startCharacter: 0, endCharacter: 6 }
      ])
        await expect(
          service.invokeWithContext(
            textContext,
            'inspect',
            JSON.stringify({ documentId, target }),
            ''
          )
        ).rejects.toMatchObject({ code: 'review_scope_denied' });
      await expect(
        service.invokeWithContext(textContext, 'render', JSON.stringify({ documentId }), '')
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
      await expect(
        service.invokeWithContext(
          textContext,
          'transact',
          JSON.stringify({
            documentId,
            baseVersion: 1,
            baseDigest: digest,
            commands: [{ type: 'rotatePdfPage', page: 2, degrees: 90 }]
          }),
          'text-cannot-write'
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
      await expect(
        service.invokeWithContext(
          context,
          'inspect',
          JSON.stringify({ documentId, target: { page: 1 } }),
          ''
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
      const region = {
        coordinateSpace: 'displayedCropPageTopLeftPt',
        xMinPt: 0,
        yMinPt: 0,
        xMaxPt: 100,
        yMaxPt: 50
      };
      const regionContext = { ...context, reviews: [{ ...scope, region }] };
      const selectedRegion = (await service.invokeWithContext(
        regionContext,
        'inspect',
        JSON.stringify({ documentId }),
        ''
      )) as { metadata: Record<string, unknown> };
      expect(selectedRegion.metadata).toMatchObject({
        partial: true,
        target: { page: 2, region },
        pages: [{ page: 2, text: '', textPositionStatus: 'unavailable' }]
      });
      expect(JSON.stringify(selectedRegion.metadata)).not.toContain('Secret page');
      const containedRegion = {
        coordinateSpace: 'displayedCropPageTopLeftPt' as const,
        xMinPt: 10,
        yMinPt: 30,
        xMaxPt: 110,
        yMaxPt: 70
      };
      const containedContext = { ...context, reviews: [{ ...scope, region: containedRegion }] };
      const contained = (await service.invokeWithContext(
        containedContext,
        'inspect',
        JSON.stringify({ documentId }),
        ''
      )) as { metadata: Record<string, unknown> };
      expect(contained.metadata).toMatchObject({
        partial: true,
        target: { page: 2, region: containedRegion },
        pages: [{ page: 2, text: 'Secret page' }]
      });
      expect(JSON.stringify(contained.metadata)).not.toContain('Hello PDF');
      await expect(
        service.invokeWithContext(
          regionContext,
          'inspect',
          JSON.stringify({ documentId, target: { page: 2 } }),
          ''
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
    } finally {
      await service.close();
      await host.dispose();
    }
  });
});

async function outlineFixture(chapterTitle = 'Chapter 1'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let index = 0; index < 3; index += 1) doc.addPage([200, 100]);
  const ctx = doc.context;
  const pageRef = (index: number) => doc.getPage(index).ref;
  const dest = (index: number) =>
    ctx.obj([
      pageRef(index),
      PDFName.of('XYZ'),
      PDFNumber.of(0),
      PDFNumber.of(100),
      PDFNumber.of(0)
    ]);
  const rootRef = ctx.nextRef();
  const chapter1 = ctx.nextRef(),
    section = ctx.nextRef(),
    chapter2 = ctx.nextRef();
  const item = (ref: PDFRef, entries: Record<string, unknown>) => {
    const dict = PDFDict.withContext(ctx);
    for (const [key, value] of Object.entries(entries)) dict.set(PDFName.of(key), value as never);
    ctx.assign(ref, dict);
  };
  const root = PDFDict.withContext(ctx);
  root.set(PDFName.of('Type'), PDFName.of('Outlines'));
  root.set(PDFName.of('First'), chapter1);
  root.set(PDFName.of('Last'), chapter2);
  root.set(PDFName.of('Count'), PDFNumber.of(3));
  ctx.assign(rootRef, root);
  item(chapter1, {
    Title: PDFString.of(chapterTitle),
    Parent: rootRef,
    Next: chapter2,
    First: section,
    Last: section,
    Count: PDFNumber.of(1),
    Dest: dest(0)
  });
  item(section, { Title: PDFString.of('Section 1.1'), Parent: chapter1, Dest: dest(1) });
  item(chapter2, {
    Title: PDFString.of('Chapter 2'),
    Parent: rootRef,
    Prev: chapter1,
    Dest: dest(2)
  });
  doc.catalog.set(PDFName.of('Outlines'), rootRef);
  return new Uint8Array(await doc.save());
}

test('reads a depth-first PDF outline with resolved target pages', async () => {
  const engine = new PdfFormatEngine();
  const inspected = await engine.inspect(await outlineFixture());
  expect(inspected.metadata['outline']).toEqual([
    { title: 'Chapter 1', page: 1, level: 0 },
    { title: 'Section 1.1', page: 2, level: 1 },
    { title: 'Chapter 2', page: 3, level: 0 }
  ]);
  // A scoped page read does not carry the document-wide outline.
  const page = await engine.inspect(await outlineFixture(), { page: 2 });
  expect(page.metadata['outline']).toBeUndefined();
});

test('retains navigable PDF bookmarks grouped under a blank title', async () => {
  const inspected = await new PdfFormatEngine().inspect(await outlineFixture(' '));
  expect(inspected.metadata['outline']).toEqual([
    { title: 'Section 1.1', page: 2, level: 0 },
    { title: 'Chapter 2', page: 3, level: 0 }
  ]);
});

test('renders bounded PDF page images in the worker with explicit remaining coverage', async () => {
  const host = new ComputeHost({ maxWorkers: 1 });
  try {
    const result = await host.run<{
      metadata: {
        pageCount: number;
        pages: { page: number; width: number; height: number; png: string }[];
        nextPage: number | null;
        coverage: string;
      };
    }>({
      operation: 'render-pages',
      format: 'pdf',
      content: pdfFixture(3),
      target: JSON.stringify({ fromPage: 2, count: 1 })
    });
    expect(result.metadata).toMatchObject({ pageCount: 3, nextPage: 3, coverage: 'partial' });
    expect(result.metadata.pages).toHaveLength(1);
    const page = result.metadata.pages[0]!;
    expect(page).toMatchObject({ page: 2, width: 400, height: 200 });
    expect(Buffer.from(page.png, 'base64').subarray(0, 8)).toEqual(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    );
    await expect(
      host.run({
        operation: 'render-pages',
        format: 'pdf',
        content: pdfFixture(),
        target: JSON.stringify({ count: 5 })
      })
    ).rejects.toThrow();
  } finally {
    await host.dispose();
  }
});
