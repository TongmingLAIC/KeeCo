import { simpleParser } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer';
import type { MailRequest } from './imap.js';

export const sourceLimit = 2 * 1024 * 1024;
const textLimit = 32_000;

export async function readMime(source: Buffer, size: number) {
  const parsed = await simpleParser(source.subarray(0, sourceLimit), {
    skipImageLinks: true,
    skipTextToHtml: true,
    skipTextLinks: true,
    ignoreEmbedded: true,
    checksumAlgo: false,
    maxHtmlLengthToParse: sourceLimit,
    maxHeadSize: 128 * 1024,
    maxChildNodes: 256
  });
  const text = parsed.text ?? '';
  const partial = size > source.length || source.length > sourceLimit;
  return {
    text: text.slice(0, textLimit),
    truncated: partial || text.length > textLimit || !!parsed.textConversionError,
    attachments: parsed.attachments.slice(0, 32).map((attachment) => ({
      name: attachment.filename?.slice(0, 255) ?? '',
      contentType: attachment.contentType,
      size: partial ? null : attachment.size
    }))
  };
}

export function composeDraft(
  email: string,
  draft: Extract<MailRequest, { kind: 'draft' }>,
  parentId?: string
) {
  return new MailComposer({
    from: email,
    to: draft.to,
    cc: draft.cc,
    subject: draft.subject,
    text: draft.text,
    inReplyTo: parentId,
    references: parentId,
    disableFileAccess: true,
    disableUrlAccess: true
  })
    .compile()
    .build();
}
