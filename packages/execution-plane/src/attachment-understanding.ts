import { sha256BytesHex } from '@keeco/contracts/sha256';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import type { DocumentAttachmentBytes } from '@keeco/document';
import type { ModelContentPart } from '@keeco/agent-runtime';
import type { AttachmentUnderstanding } from '@keeco/document/portable';
import { attachmentTextWindow, ATTACHMENT_TURN_BYTES } from './attachment-text-window.js';

/** Original media is never gated on a text parser; Office data retains its source structure. */
export async function prepareAttachmentInput(input: {
  attachment: DocumentAttachmentBytes;
  protocol: string;
  /** Session inputs can carry a bounded view. Other consumers require the complete source. */
  reader?: string | null;
  maxBytes?: number;
  /** A host with direct PDF transport can bound the original independently of the text window. */
  nativePdfMaxBytes?: number | undefined;
  understand?: () => Promise<AttachmentUnderstanding>;
  extractText?: () => Promise<import('@keeco/document/portable').AttachmentTextExtraction>;
}): Promise<{
  text: string;
  contentParts: readonly ModelContentPart[];
  contentDigest: string;
  partial?: true;
}> {
  const file = input.attachment;
  const mime = file.mediaType.split(';')[0]!.trim().toLowerCase();
  // BYTE hash of the raw attachment payload (a Buffer on Node, a Uint8Array
  // in the trusted bundle) — identical bytes to the former
  // `createHash('sha256').update(file.content)`, never the UTF-8 text hash.
  const contentDigest = `sha256:${sha256BytesHex(file.content)}`;
  const native = (type: 'image' | 'audio' | 'video' | 'file') => {
    const text = JSON.stringify({
      attachmentId: file.id,
      name: file.name,
      contentDigest,
      handling: 'native'
    });
    return {
      text,
      contentDigest,
      contentParts: [
        { type: 'text' as const, text },
        {
          type,
          source: {
            kind: 'attachment' as const,
            attachmentId: file.id,
            mediaType: file.mediaType,
            byteSize: file.content.length,
            digest: contentDigest
          },
          name: file.name
        }
      ]
    };
  };
  if (mime.startsWith('image/')) return native('image');
  if (mime.startsWith('audio/')) return native('audio');
  if (mime.startsWith('video/')) return native('video');
  const windowed = input.reader !== undefined;
  const oversized = windowed && file.content.length > (input.maxBytes ?? ATTACHMENT_TURN_BYTES);
  if (
    mime === 'application/pdf' &&
    (input.nativePdfMaxBytes === undefined
      ? !oversized
      : file.content.length <= input.nativePdfMaxBytes) &&
    ['openai.chat', 'openai.responses', 'anthropic.messages', 'gemini.generate_content'].includes(
      input.protocol
    )
  )
    return native('file');
  let text: string;
  let partial = false;
  const rangeNotice =
    'Use an available attachment reader with this attachmentId and contentDigest for missing pages or cells needed for the request. Report any remaining gaps.';
  let processing: 'plain-text-v1' | 'document-parse-v1' = 'plain-text-v1';
  const windowText = (source: Parameters<typeof attachmentTextWindow>[0]) => {
    const view = attachmentTextWindow(source, input);
    partial = view.coverage === 'partial';
    return JSON.stringify(view);
  };
  if (mime.startsWith('text/') || mime === 'application/json') {
    const source = {
      attachmentId: file.id,
      name: file.name,
      contentDigest,
      text: decodeUtf8Bytes(file.content)
    };
    text = windowed
      ? windowText({ ...source, format: 'text', coverage: 'complete' })
      : JSON.stringify(source);
  } else if (input.understand) {
    const result = await input.understand();
    if (result.contentDigest !== contentDigest) throw new Error('attachment_version_changed');
    if (!windowed && result.coverage === 'no-extractable-text') return native('file');
    processing = 'document-parse-v1';
    partial = result.coverage === 'partial';
    text = windowed
      ? windowText(result)
      : JSON.stringify({
          ...result,
          handling: 'document-structure',
          ...(partial ? { notice: rangeNotice } : {})
        });
  } else if (input.extractText) {
    processing = 'document-parse-v1';
    const result = await input.extractText();
    if (result.contentDigest !== contentDigest) throw new Error('attachment_version_changed');
    partial = result.truncated;
    const source = {
      attachmentId: file.id,
      name: file.name,
      ...result,
      ...(result.truncated ? { notice: rangeNotice } : {}),
      coverage: result.truncated ? 'partial' : 'complete'
    } as const;
    text = windowed
      ? windowText({ ...source, format: file.name.split('.').at(-1)?.toLowerCase() ?? 'document' })
      : JSON.stringify(source);
  } else {
    if (oversized) throw new Error('attachment_reader_unavailable');
    return native('file');
  }
  return {
    text,
    ...(partial ? { partial: true } : {}),
    contentDigest,
    contentParts: [
      {
        type: 'text',
        text,
        source: {
          kind: 'attachment',
          processing,
          name: file.name,
          attachmentId: file.id,
          mediaType: file.mediaType,
          byteSize: file.content.length,
          digest: contentDigest
        }
      }
    ]
  };
}
