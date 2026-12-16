import { PDFDocument } from 'pdf-lib';
import { PdfFormatEngine } from '../packages/plugins/src/modules/office/service/src/pdf-format.js';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { prepareAttachmentInput } from '../packages/execution-plane/src/attachment-understanding.js';
import { createSessionAttachmentReader } from '../packages/execution-plane/src/session-attachment-reader.js';
import { understandingFromInspection } from '../packages/plugins/src/modules/office/service/src/attachment-understanding.js';

const content = Buffer.from('test bytes');
const contentDigest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
const attachment = { id: 'owned', name: 'source.pdf', mediaType: 'application/pdf', content };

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
