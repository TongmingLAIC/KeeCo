/** Prepared for the unified verification phase. */
import { Context } from '@keeco/cordis';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { describe, expect, it, vi } from 'vitest';
import { DocumentError, InMemoryDocumentStore } from '@keeco/document';
import { ComputeHost, attachmentTextFromInspection, type AttachmentsPort } from '@keeco/office';
import { createOfficePlugin } from '@keeco/plugins/documents';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';

describe('attachment extraction using the existing Office host', () => {
  it('preserves attachment text beyond the former 200,000 character limit', () => {
    const text = '资料'.repeat(110_000) + '完整结尾';
    expect(attachmentTextFromInspection('pdf', { text })).toEqual({ text, truncated: false });
  });
  it('parses a real DOCX, memoizes digest-bound extraction without new hash-ID artifacts and keeps it owner-scoped', async () => {
    const created = new DocxFormatEngine().create('项目资料', '');
    const files = new Map<string, { name: string; content: Uint8Array }>([
      ['tenant:alice:source', { name: '资料.docx', content: created.document }]
    ]);
    let published = 0;
    const attachments: AttachmentsPort = {
      async read(actor, id) {
        const file = files.get(`${actor.tenantId}:${actor.userId}:${id}`);
        if (!file) throw new DocumentError('document_not_found', 'Attachment not found');
        return file;
      },
      async publish(actor, id, name, content) {
        files.set(`${actor.tenantId}:${actor.userId}:${id}`, { name, content });
        published += 1;
        return { id, name };
      }
    };
    const root = new Context();
    const fiber = root.plugin(
      createOfficePlugin({
        store: new InMemoryDocumentStore(),
        attachments,
        installationAuthorizer: { authorize: async () => true }
      })
    );
    await fiber;
    // Observe real worker dispatches; no parser or model response is replaced.
    const dispatches = vi.spyOn(ComputeHost.prototype, 'run');
    try {
      const actor = { tenantId: 'tenant', userId: 'alice' };
      const first = await root.office.extractAttachmentText(actor, 'source');
      expect(first.text).toContain('项目资料');
      expect(first.contentDigest).toMatch(/^sha256:/);
      expect(await root.office.extractAttachmentText(actor, 'source')).toEqual(first);
      expect(await root.office.extractFileText('project/renamed.docx', created.document)).toEqual(
        first
      );
      expect(dispatches).toHaveBeenCalledTimes(1);
      first.text = '调用者改写';
      expect(
        (await root.office.extractFileText('project/renamed.docx', created.document)).text
      ).toContain('项目资料');
      const changed = new DocxFormatEngine().create('修改后的项目资料', '');
      const next = await root.office.extractFileText('project/renamed.docx', changed.document);
      expect(next.text).toContain('修改后的项目资料');
      expect(next.contentDigest).not.toBe(first.contentDigest);
      expect(dispatches).toHaveBeenCalledTimes(2);
      await expect(
        root.office.extractFileText('project/renamed.docx', created.document, AbortSignal.abort())
      ).rejects.toMatchObject({ name: 'AbortError' });
      await expect(root.office.extractFileText('renamed.txt', created.document)).rejects.toThrow(
        '格式'
      );
      expect(dispatches).toHaveBeenCalledTimes(2);
      expect(published).toBe(0);
      await expect(
        root.office.extractAttachmentText({ ...actor, userId: 'bob' }, 'source')
      ).rejects.toMatchObject({ code: 'document_not_found' });
      files.delete('tenant:alice:source');
      await expect(root.office.extractAttachmentText(actor, 'source')).rejects.toMatchObject({
        code: 'document_not_found'
      });
      expect(dispatches).toHaveBeenCalledTimes(2);
    } finally {
      dispatches.mockRestore();
      await fiber.dispose();
    }
  });

  it('keeps legacy attachment records out of the content cache shared with other owners', async () => {
    const sourceId = newEntityId();
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const other = { ...actor, userId: newEntityId() };
    const document = new DocxFormatEngine().create('真实原文', '').document;
    const digest = `sha256:${createHash('sha256').update(document).digest('hex')}`;
    const legacyId = `parsed_${createHash('sha256')
      .update(JSON.stringify([actor.tenantId, actor.userId, sourceId, digest, 'office-inspect-v2']))
      .digest('hex')}`;
    const text = '仅限原账号的历史缓存';
    const attachments: AttachmentsPort = {
      async read(who, id) {
        if (id === sourceId && [actor.userId, other.userId].includes(who.userId))
          return { name: '资料.docx', content: document };
        if (who.userId === actor.userId && id === legacyId)
          return {
            name: 'legacy.json',
            content: new TextEncoder().encode(
              JSON.stringify({
                text,
                truncated: false,
                parserVersion: 'office-inspect-v2',
                contentDigest: digest,
                parseDigest: `sha256:${createHash('sha256').update(text).digest('hex')}`
              })
            )
          };
        throw new DocumentError('document_not_found', 'Attachment not found');
      },
      async publish() {
        throw new Error('Extraction must not publish artifacts');
      }
    };
    const root = new Context();
    const fiber = root.plugin(
      createOfficePlugin({
        store: new InMemoryDocumentStore(),
        attachments,
        installationAuthorizer: { authorize: async () => true }
      })
    );
    await fiber;
    try {
      expect((await root.office.extractAttachmentText(actor, sourceId)).text).toBe(text);
      expect((await root.office.extractAttachmentText(other, sourceId)).text).toContain('真实原文');
      expect((await root.office.extractFileText('project.docx', document)).text).toContain(
        '真实原文'
      );
    } finally {
      await fiber.dispose();
    }
  });

  it('preserves the partial scope of a spreadsheet inspection and rejects empty scanned pages', () => {
    expect(
      attachmentTextFromInspection('xlsx', {
        sheets: [
          {
            name: '预算',
            truncated: true,
            cells: [{ cell: 'A1', value: 42, formula: 'SUM(B1:B3)', calculation: 'deferred' }]
          }
        ]
      })
    ).toMatchObject({ truncated: true, text: expect.stringContaining('A1: 42') });
    expect(() =>
      attachmentTextFromInspection('pdf', { text: '', textExtraction: 'pdfjs' })
    ).toThrow('OCR');
  });
});
