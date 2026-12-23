import type { OfficeFormat } from './formats-core.js';
import { attachmentTextFromInspection } from './attachment-text.js';

export interface AttachmentUnderstanding {
  attachmentId: string;
  name: string;
  format: OfficeFormat;
  contentDigest: string;
  parserVersion: 'office-understanding-v1';
  text: string;
  /** Original format-specific blocks, pages, sheets, cells and coverage facts. */
  structure: Record<string, unknown>;
  coverage: 'complete' | 'partial' | 'no-extractable-text';
  target: Record<string, unknown> | null;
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
