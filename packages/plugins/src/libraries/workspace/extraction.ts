import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { LocalCodeFiles } from './local-files.js';
import type { AttachmentTextExtraction } from '@keeco/document/portable';
export const textDigest = (text: string) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;
export const sheetsSchema = z.strictObject({
  format: z.literal('keeco-sheet-extraction'),
  sheets: z
    .array(
      z.strictObject({
        key: z.string(),
        name: z.string(),
        cells: z
          .array(
            z.strictObject({
              cell: z.string().regex(/^[A-Z]+[1-9][0-9]*$/),
              value: z.string(),
              type: z.string(),
              formula: z.string(),
              calculation: z.string()
            })
          )
          .max(200000)
      })
    )
    .max(100)
});
/** Structured values come from the existing Office engine; snapshot text binds them to a digest. */
export function dataSheetSnapshot(sheets: unknown) {
  return JSON.stringify(sheetsSchema.parse({ format: 'keeco-sheet-extraction', sheets }));
}
/** The current owner proved the same file identity at a newer revision. Digest,
 * parser and identity mismatches remain ordinary integrity failures. */
export class ProjectFileRevisionChanged extends Error {
  constructor() {
    super('data_source_changed');
  }
}

export interface DataProjectFilesPort {
  /** Owner-scoped workspace membership metadata only. */
  hasProject?(actor: { tenantId: string; userId: string }, sessionId: string): Promise<boolean>;
  files: Pick<LocalCodeFiles, 'readBytes' | 'sourcePath' | 'list'>;
  withWorkspaceRead?<T>(
    actor: { tenantId: string; userId: string },
    sessionId: string,
    projectId: string | undefined,
    task: () => Promise<T>
  ): Promise<T>;
  withCachedExtraction?<T>(
    task: (
      lookup: (name: string, content: Uint8Array) => AttachmentTextExtraction | undefined
    ) => Promise<T>
  ): Promise<T>;
  target(
    actor: { tenantId: string; userId: string },
    sessionId: string
  ): Promise<{ projectId: string; revision?: number }>;
  extract(
    name: string,
    content: Uint8Array,
    signal?: AbortSignal
  ): Promise<AttachmentTextExtraction>;
}

export function sessionSourceFiles(
  port: DataProjectFilesPort,
  sessionId: string
): DataProjectFilesPort['files'] {
  const read = port.withWorkspaceRead;
  if (!read) return port.files;
  return {
    readBytes: (actor, id, ...args) =>
      read(actor, sessionId, id, () => port.files.readBytes(actor, id, ...args)),
    sourcePath: (actor, id, fileId) =>
      read(actor, sessionId, id, () => port.files.sourcePath(actor, id, fileId)),
    list: (actor, id, ...args) =>
      read(actor, sessionId, id, () => port.files.list(actor, id, ...args))
  };
}

export function extractedFileText(path: string, digest: string, parsed: AttachmentTextExtraction) {
  if (parsed.contentDigest !== digest || parsed.parseDigest !== textDigest(parsed.text))
    throw new Error('data_source_changed');
  if (parsed.truncated) throw new Error('data_project_file_partial_extraction');
  if (/\.xlsx$/i.test(path)) {
    if (!parsed.sheets) throw new Error('data_sheet_structure_unavailable');
    const text = dataSheetSnapshot(parsed.sheets);
    return { text, extraction: { digest: textDigest(text), parserVersion: 'office-sheets-v1' } };
  }
  return {
    text: parsed.text,
    extraction: { digest: parsed.parseDigest, parserVersion: parsed.parserVersion }
  };
}
