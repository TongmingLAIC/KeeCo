import { sha256BytesHex } from '@keeco/contracts/sha256';
import type { DocumentAttachmentsPort } from '@keeco/document';
import type { OfficeHost } from '@keeco/plugins/documents';
import type { RunRecord } from '@keeco/agent-runtime';
import { decodeUtf8Bytes, utf8ByteLength } from '@keeco/contracts/utf8';
import {
  attachmentTextWindow,
  ATTACHMENT_TURN_BYTES,
  ATTACHMENT_WINDOW_BYTES
} from './attachment-text-window.js';
import { z } from 'zod';

const textTarget = z.strictObject({
  offset: z.number().int().nonnegative().default(0),
  maxCharacters: z.number().int().min(1).max(65_536).default(24_000)
});

function readTextRange(
  run: RunRecord,
  source: Parameters<typeof attachmentTextWindow>[0],
  target: z.infer<typeof textTarget>
) {
  // Only the sealed attachment part and a fresh, byte-pinned parse can prove the initial span.
  const verifiedPreview =
    target.offset > 0 &&
    target.offset <= ATTACHMENT_TURN_BYTES &&
    source.coverage === 'complete' &&
    !run.input.context &&
    run.input.sessionContext?.sections.some((section) => {
      const part = section.contentParts?.[0];
      if (
        section.role !== 'input' ||
        !section.inputId ||
        part?.type !== 'text' ||
        part.source?.kind !== 'attachment' ||
        !part.source.processing ||
        part.source.attachmentId !== source.attachmentId ||
        part.source.digest !== source.contentDigest ||
        part.text !== section.text ||
        part.text.length > ATTACHMENT_TURN_BYTES
      )
        return false;
      try {
        const view = JSON.parse(part.text);
        return (
          view.attachmentId === source.attachmentId &&
          view.contentDigest === source.contentDigest &&
          view.format === source.format &&
          view.totalCharacters === source.text.length &&
          view.sourceCoverage === 'complete' &&
          view.offset === 0 &&
          view.nextOffset === target.offset &&
          view.text === source.text.slice(0, target.offset)
        );
      } catch {
        return false;
      }
    });
  return attachmentTextWindow(source, target, verifiedPreview);
}

export function createSessionAttachmentReader(
  attachments: Pick<DocumentAttachmentsPort, 'read'>,
  office: Partial<Pick<OfficeHost, 'understandAttachment' | 'renderAttachmentPages'>>
) {
  return async (
    run: RunRecord,
    input: {
      attachmentId: string;
      digest: string;
      mode: 'structure' | 'pages';
      target?: Record<string, unknown>;
      fromPage?: number;
      count?: number;
    },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> => {
    const principal = run.input.principal;
    if (!principal || principal.subject.kind !== 'user')
      throw new Error('attachment_user_required');
    const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
    const original = await attachments.read(actor, input.attachmentId);
    signal?.throwIfAborted();
    const digest = `sha256:${sha256BytesHex(original.content)}`;
    if (digest !== input.digest) throw new Error('attachment_version_changed');
    if (input.mode === 'structure') {
      const mime = original.mediaType.split(';')[0]!.trim().toLowerCase();
      if (mime.startsWith('text/') || mime === 'application/json') {
        return readTextRange(
          run,
          {
            attachmentId: input.attachmentId,
            name: original.name,
            contentDigest: digest,
            format: 'text',
            text: decodeUtf8Bytes(original.content),
            coverage: 'complete'
          },
          textTarget.parse(input.target ?? {})
        );
      }
      const range =
        !input.target ||
        !Object.keys(input.target).length ||
        'offset' in input.target ||
        'maxCharacters' in input.target
          ? textTarget.parse(input.target ?? {})
          : undefined;
      if (!office.understandAttachment) throw new Error('attachment_reader_unavailable');
      const result = await office.understandAttachment(
        actor,
        input.attachmentId,
        range ? undefined : input.target,
        signal
      );
      if (result.contentDigest !== input.digest) throw new Error('attachment_version_changed');
      if (range) return readTextRange(run, result, range);
      if (utf8ByteLength(JSON.stringify(result)) > ATTACHMENT_WINDOW_BYTES)
        throw new Error(
          'Attachment range too large. Select a smaller range or use target.offset for text.'
        );
      return { ...result };
    }
    if (!office.renderAttachmentPages) throw new Error('attachment_reader_unavailable');
    const visual = await office.renderAttachmentPages(
      actor,
      input.attachmentId,
      {
        ...(input.fromPage !== undefined ? { fromPage: input.fromPage } : {}),
        ...(input.count !== undefined ? { count: input.count } : {})
      },
      signal
    );
    if (visual.contentDigest !== input.digest) throw new Error('attachment_version_changed');
    return {
      ...visual,
      modelContentParts: visual.pages.map((page) => ({
        type: 'image',
        name: page.name,
        source: {
          kind: 'attachment',
          attachmentId: page.attachmentId,
          mediaType: page.mimeType,
          digest: page.digest,
          byteSize: page.byteSize
        }
      }))
    };
  };
}
