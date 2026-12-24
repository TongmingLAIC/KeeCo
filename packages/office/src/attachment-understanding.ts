import type { AttachmentUnderstanding as DocumentAttachmentUnderstanding } from '@keeco/document/portable';
import type { OfficeFormat } from './formats-core.js';
import { attachmentTextFromInspection } from './attachment-text.js';

export interface AttachmentUnderstanding extends DocumentAttachmentUnderstanding {
  format: OfficeFormat;
  parserVersion: 'office-understanding-v1';
}

export function understandingFromInspection(input: {
  attachmentId: string;
  name: string;
  format: OfficeFormat;
  contentDigest: string;
  metadata: unknown;
  target?: Record<string, unknown>;
}): AttachmentUnderstanding {
  const structure =
    input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
      ? (input.metadata as Record<string, unknown>)
      : {};
  let text = '';
  let partial = Boolean(input.target);
  if (input.format === 'pdf' && Array.isArray(structure['pages'])) {
    partial ||= structure['pages'].some((page) => page?.hasExtractableText === false);
  }
  try {
    const parsed = attachmentTextFromInspection(input.format, structure);
    text = parsed.text;
    partial ||= parsed.truncated;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('OCR')) throw error;
  }
  return {
    attachmentId: input.attachmentId,
    name: input.name,
    format: input.format,
    contentDigest: input.contentDigest,
    parserVersion: 'office-understanding-v1',
    text,
    structure,
    target: input.target ?? null,
    coverage: !text ? 'no-extractable-text' : partial ? 'partial' : 'complete'
  };
}
