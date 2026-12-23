import { PDFDocument } from 'pdf-lib';
import { PdfFormatEngine } from '../packages/office/src/pdf-format.js';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { prepareAttachmentInput } from '../packages/execution-plane/src/attachment-understanding.js';
import { sessionAttachmentOptions } from '../packages/execution-plane/src/attachment-text-window.js';
import { createSessionAttachmentReader } from '../packages/execution-plane/src/session-attachment-reader.js';
import { documentModelMediaReader } from '../packages/execution-plane/src/model-media.js';
import { understandingFromInspection } from '../packages/office/src/attachment-understanding.js';

const content = Buffer.from('test bytes');
const contentDigest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
const attachment = { id: 'owned', name: 'source.pdf', mediaType: 'application/pdf', content };

it('follows edits for original files in both text and native media reads', async () => {
  const actor = { tenantId: 't', userId: 'owner' };
  const latest = Buffer.from('current file');
  const read = createSessionAttachmentReader(
    {
      read: async () => ({
        ...attachment,
        mediaType: 'text/plain',
        content: latest,
        originalFile: true
      })
    },
    {}
  );
  const run = {
    input: { principal: { tenantId: 't', subject: { kind: 'user', id: 'owner' } } }
  } as never;
  expect(
    await read(run, { attachmentId: attachment.id, digest: contentDigest, mode: 'structure' })
  ).toMatchObject({
    text: 'current file',
    contentDigest: 'sha256:' + createHash('sha256').update(latest).digest('hex')
  });
  const source = {
    kind: 'attachment' as const,
    attachmentId: attachment.id,
    mediaType: 'image/png',
    digest: contentDigest
  };
  const file = { ...attachment, mediaType: source.mediaType, content: latest };
  const media = documentModelMediaReader({
    read: vi
      .fn()
      .mockResolvedValueOnce({ ...file, originalFile: true })
      .mockResolvedValueOnce(file),
    publish: vi.fn()
  });
  await expect(media(actor, source)).resolves.toMatchObject({ data: latest.toString('base64') });
  await expect(media(actor, source)).rejects.toThrow('model_attachment_version_changed');
});

it.each(['text/plain; charset=utf-8', 'application/json'])(
  'rereads %s by verified byte digest with bounded text coverage',
  async (mediaType) => {
    const bytes = Buffer.from('订购 105 件，实收 101 件。');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const readAttachment = vi.fn(async () => ({
      ...attachment,
      mediaType,
      name: '到货单.txt',
      content: bytes
    }));
    const office = { understandAttachment: vi.fn(), renderAttachmentPages: vi.fn() };
    const read = createSessionAttachmentReader({ read: readAttachment } as never, office);
    const run = {
      input: { principal: { tenantId: 't', subject: { kind: 'user', id: 'owner' } } }
    } as never;
    const request = { attachmentId: 'owned', digest, mode: 'structure' as const };
    expect(await read(run, request)).toMatchObject({
      text: bytes.toString(),
      coverage: 'complete',
      contentDigest: digest
    });
    const first = await read(run, { ...request, target: { maxCharacters: 8 } });
    expect(first).toMatchObject({
      text: bytes.toString().slice(0, 8),
      coverage: 'partial',
      nextOffset: 8
    });
    const last = await read(run, { ...request, target: { offset: first.nextOffset } });
    expect(String(first.text) + String(last.text)).toBe(bytes.toString());
    expect(last).not.toHaveProperty('nextOffset');
    await expect(read(run, { ...request, digest: 'stale' })).rejects.toThrow(
      'attachment_version_changed'
    );
    await expect(read(run, { ...request, target: { offset: 999 } })).rejects.toThrow(
      'attachment_text_offset_out_of_range'
    );
    await expect(read(run, { ...request, target: { maxCharacters: 100000 } })).rejects.toThrow();
    expect(readAttachment).toHaveBeenCalledWith({ tenantId: 't', userId: 'owner' }, 'owned');
    expect(office.understandAttachment).not.toHaveBeenCalled();
    expect(office.renderAttachmentPages).not.toHaveBeenCalled();
  }
);

describe('attachment preparation uses native media and Document structure', () => {
  it.each(['image/png', 'audio/mpeg', 'audio/pcm;rate=24000', 'video/mp4'])(
    'does not require a text parser for %s',
    async (mediaType) => {
      const understand = vi.fn(() => {
        throw Error('must not parse native media');
      });
      const result = await prepareAttachmentInput({
        attachment: { ...attachment, mediaType },
        protocol: 'gemini.generate_content',
        understand
      });
      expect(result.contentParts[1]).toMatchObject({
        type: mediaType.split('/')[0],
        source: { attachmentId: 'owned', digest: contentDigest, mediaType }
      });
      expect(understand).not.toHaveBeenCalled();
    }
  );
  it('keeps native PDFs and partial spreadsheet structure without claiming complete reading', async () => {
    const pdf = await prepareAttachmentInput({ attachment, protocol: 'openai.responses' });
    expect(pdf.partial).toBeUndefined();
    expect(pdf.contentParts[1]).toMatchObject({ type: 'file' });
    const structure = {
      sheets: [
        {
          name: 'Data',
          truncated: true,
          cells: [{ cell: 'B4', formula: '=SUM(B1:B3)', value: 6, calculation: 'cached' }]
        }
      ]
    };
    const understood = understandingFromInspection({
      attachmentId: 'owned',
      name: 'source.xlsx',
      contentDigest,
      format: 'xlsx',
      metadata: structure
    });
    const result = await prepareAttachmentInput({
      attachment: {
        ...attachment,
        name: 'source.xlsx',
        mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      },
      protocol: 'openai.chat',
      understand: async () => understood
    });
    expect(result.partial).toBe(true);
    expect(JSON.parse(result.text)).toMatchObject({
      coverage: 'partial',
      structure,
      handling: 'document-structure'
    });
    expect(result.contentParts[0]).toMatchObject({ source: { digest: contentDigest } });
    await expect(
      prepareAttachmentInput({
        attachment: {
          ...attachment,
          name: 'source.xlsx',
          mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        },
        protocol: 'openai.chat',
        understand: async () => ({ ...understood, contentDigest: 'wrong' })
      })
    ).rejects.toThrow('attachment_version_changed');
    expect(
      understandingFromInspection({
        attachmentId: 'owned',
        name: 'scan.pdf',
        contentDigest,
        format: 'pdf',
        metadata: { text: '', pages: [{ page: 1 }] }
      }).coverage
    ).toBe('no-extractable-text');
  });
  it('reports missing visual pages and retains text returned by a targeted PDF inspection', async () => {
    const read = (metadata: unknown, target?: Record<string, unknown>) =>
      understandingFromInspection({
        attachmentId: attachment.id,
        name: attachment.name,
        contentDigest,
        format: 'pdf',
        metadata,
        ...(target ? { target } : {})
      });
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('first page');
    const engine = new PdfFormatEngine();
    expect(read((await engine.inspect(await pdf.save())).metadata).coverage).toBe('complete');
    pdf.addPage();
    const bytes = await pdf.save();
    expect(read((await engine.inspect(bytes)).metadata)).toMatchObject({
      coverage: 'partial',
      structure: {
        pages: [
          { page: 1, hasExtractableText: true },
          { page: 2, hasExtractableText: false }
        ]
      }
    });
    const target = { page: 1 };
    expect(read((await engine.inspect(bytes, target)).metadata, target)).toMatchObject({
      coverage: 'partial',
      text: 'first page'
    });
    pdf.addPage().drawText('last page');
    const content = await pdf.save();
    const digest = 'sha256:' + createHash('sha256').update(content).digest('hex');
    const preview = await prepareAttachmentInput({
      attachment: { ...attachment, content: Buffer.from(content) },
      protocol: 'openai.chat',
      reader: 'session.attachment.read',
      maxBytes: 768,
      understand: async () => ({
        ...read((await engine.inspect(content)).metadata),
        contentDigest: digest
      })
    });
    expect(JSON.parse(preview.text)).toMatchObject({
      text: 'first page last page',
      locations: [
        [0, 'page 1'],
        [11, 'page 3']
      ],
      sourceCoverage: 'partial',
      firstMissingPage: 2,
      missingPageCount: 1,
      notice: expect.stringContaining('mode=pages')
    });
    await expect(
      prepareAttachmentInput({
        attachment: { ...attachment, content: Buffer.from(content) },
        protocol: 'openai.chat',
        reader: null,
        maxBytes: 768
      })
    ).rejects.toThrow('attachment_reader_unavailable');
  });
  it('range reader rechecks owner/version and returns durable page media for the tool loop', async () => {
    const attachments = {
      read: vi.fn(async (actor: { userId: string }) => {
        if (actor.userId !== 'alice') throw Error('denied');
        return attachment;
      }),
      publish: vi.fn()
    };
    const office = {
      understandAttachment: vi.fn(async () =>
        understandingFromInspection({
          attachmentId: 'owned',
          name: 'source.pdf',
          contentDigest,
          format: 'pdf',
          metadata: { text: 'page' }
        })
      ),
      renderAttachmentPages: vi.fn(async () => ({
        attachmentId: 'owned',
        contentDigest,
        pageCount: 3,
        nextPage: 2,
        coverage: 'partial',
        pages: [
          {
            attachmentId: 'derived',
            name: 'page.png',
            byteSize: 8,
            mimeType: 'image/png',
            digest: contentDigest,
            page: 1,
            width: 10,
            height: 10
          }
        ]
      }))
    };
    const read = createSessionAttachmentReader(attachments as never, office as never);
    const run = {
      input: { principal: { tenantId: 't', subject: { kind: 'user', id: 'alice' } } }
    } as never;
    const result = await read(run, {
      attachmentId: 'owned',
      digest: contentDigest,
      mode: 'pages',
      count: 1
    });
    expect(result).toMatchObject({
      nextPage: 2,
      coverage: 'partial',
      modelContentParts: [
        { type: 'image', source: { kind: 'attachment', attachmentId: 'derived', byteSize: 8 } }
      ]
    });
    await expect(
      read(run, { attachmentId: 'owned', digest: 'wrong', mode: 'pages' })
    ).rejects.toThrow('attachment_version_changed');
    await expect(
      read(
        { input: { principal: { tenantId: 't', subject: { kind: 'user', id: 'bob' } } } } as never,
        { attachmentId: 'owned', digest: contentDigest, mode: 'pages' }
      )
    ).rejects.toThrow('denied');
    expect(office.renderAttachmentPages).toHaveBeenCalledTimes(1);
  });
  it('preserves PDF identity across native routes and text-only review', async () => {
    const understand = vi.fn(async () =>
      understandingFromInspection({
        attachmentId: attachment.id,
        name: attachment.name,
        contentDigest,
        format: 'pdf',
        metadata: { text: 'page one', textTruncated: true }
      })
    );
    const prepare = (protocol: string) =>
      prepareAttachmentInput({ attachment, protocol, understand });
    const source = { attachmentId: attachment.id, digest: contentDigest };
    const native = await prepare('openai.responses');
    expect(native.contentParts[1]).toMatchObject({ type: 'file', source });
    expect(understand).not.toHaveBeenCalled();
    const review = await prepare('');
    expect(review).toMatchObject({
      contentDigest,
      partial: true,
      contentParts: [{ type: 'text', source: { ...source, processing: 'document-parse-v1' } }]
    });
    expect(JSON.parse(review.text)).toMatchObject({ text: 'page one', coverage: 'partial' });
    expect(await prepare('anthropic.messages')).toEqual(native);
    expect(understand).toHaveBeenCalledOnce();
    understand.mockRejectedValueOnce(new Error('access revoked'));
    await expect(prepare('')).rejects.toThrow('access revoked');
  });
});

it.each(['docx', 'pptx', 'xlsx', 'pdf', 'text'] as const)(
  'preserves the full ordered %s text across byte-bounded previews and verified reads',
  async (format) => {
    const body = '测量值📋\t"引用"\\\n'.repeat(6000);
    const metadata = {
      blocks: [
        { blockId: 'p1', text: body, table: 't1', row: 1, column: 2, runs: [{ text: body }] }
      ],
      slides: [{ slideId: 's3', elements: [{ text: body }] }],
      sheets: [{ name: '数据', cells: [{ cell: 'D1', value: body }] }],
      pageCount: 1,
      pages: [{ page: 1, hasExtractableText: true }],
      text: body,
      templateProfile: { styles: 'format-only'.repeat(60_000) }
    };
    const file = {
      ...attachment,
      name: 'sample.' + format,
      mediaType: format === 'text' ? 'text/plain' : 'application/' + format,
      content: Buffer.from(body)
    };
    const digest = 'sha256:' + createHash('sha256').update(file.content).digest('hex');
    const result = understandingFromInspection({
      attachmentId: file.id,
      name: file.name,
      contentDigest: digest,
      format: format === 'text' ? 'docx' : format,
      metadata
    });
    const understand = vi.fn(async () => result);
    const prepared = await prepareAttachmentInput({
      attachment: file,
      protocol: 'openai.chat',
      ...sessionAttachmentOptions([{ capability: 'session.attachment.read' }], 1),
      understand
    });
    expect(prepared.partial).toBe(true);
    expect(prepared.text).not.toContain('format-only');
    expect(prepared.text).toContain('session.attachment.read');
    const readAttachment = vi.fn(async () => file);
    const read = createSessionAttachmentReader({ read: readAttachment } as never, {
      understandAttachment: understand,
      renderAttachmentPages: vi.fn()
    });
    const section = {
      role: 'input',
      inputId: 'source',
      text: prepared.text,
      contentParts: prepared.contentParts
    };
    const run = {
      input: {
        principal: { tenantId: 't', subject: { kind: 'user', id: 'alice' } },
        sessionContext: { sections: [section] }
      }
    } as never;
    let page = JSON.parse(prepared.text);
    if (format === 'docx') expect(page.locations).toEqual([[0, 'p1@t1[1,2]']]);
    if (format === 'pptx') expect(page.locations).toEqual([[0, 's3']]);
    if (format === 'xlsx') expect(page.locations).toEqual([[0, '数据']]);
    if (format === 'pdf') expect(page.pageCount).toBe(1);
    let joined = '';
    let count = 0;
    for (;;) {
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(24 * 1024);
      if (count === 1) expect(page.verifiedPreviewEnd).toBe(joined.length);
      else expect(page.verifiedPreviewEnd).toBeUndefined();
      expect(page).toMatchObject({
        attachmentId: file.id,
        contentDigest: digest,
        coverage: 'partial',
        sourceCoverage: 'complete',
        offset: joined.length,
        totalCharacters: result.text.length
      });
      expect(page.text.length).toBeGreaterThan(0);
      expect(page.text.isWellFormed()).toBe(true);
      joined += page.text;
      if (page.nextOffset === undefined) break;
      expect(page.nextOffset).toBe(joined.length);
      page = await read(run, {
        attachmentId: file.id,
        digest,
        mode: 'structure',
        target: { offset: page.nextOffset }
      });
      count++;
    }
    expect(joined).toBe(result.text);
    expect(readAttachment).toHaveBeenCalledTimes(count);
    expect(understand).toHaveBeenCalledTimes(format === 'text' ? 0 : count + 1);
    if (format === 'text') {
      const offset = JSON.parse(prepared.text).nextOffset;
      const request = { attachmentId: file.id, digest, mode: 'structure' as const };
      section.contentParts = [{ type: 'text', text: section.text }];
      expect(await read(run, { ...request, target: { offset } })).not.toHaveProperty(
        'verifiedPreviewEnd'
      );
      await expect(
        read(run, { ...request, target: { offset, verifiedPreviewEnd: offset } })
      ).rejects.toThrow();
    }
  }
);

it('keeps the compact text without reader access and reports any missing portion', async () => {
  const data = '甲方和乙方。'.repeat(2000);
  const input = {
    attachment: {
      ...attachment,
      name: '文本.txt',
      mediaType: 'text/plain',
      content: Buffer.from(data)
    },
    protocol: 'openai.chat'
  };
  const complete = await prepareAttachmentInput({ ...input, ...sessionAttachmentOptions([], 1) });
  expect(JSON.parse(complete.text)).toMatchObject({ coverage: 'complete', text: data });
  const withReader = await prepareAttachmentInput({
    ...input,
    ...sessionAttachmentOptions(
      [{ capability: 'example.read', sessionRole: 'attachmentReader' }],
      1
    )
  });
  expect(withReader.text).toEqual(complete.text);
  const partial = await prepareAttachmentInput({ ...input, ...sessionAttachmentOptions([], 12) });
  expect(Buffer.byteLength(partial.text) * 12).toBeLessThanOrEqual(96 * 1024);
  expect(JSON.parse(partial.text)).toMatchObject({
    coverage: 'partial',
    notice: expect.stringContaining('unavailable'),
    totalCharacters: data.length
  });
});
