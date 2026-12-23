import { fileBrowseInputSchema } from '@keeco/contracts/file-catalog';
import { z } from 'zod';
import { fileOperation } from './operations.js';
export const fileToolDefinitions = [
  {
    id: 'files.list',
    title: '浏览个人文件',
    description:
      'Search personal files by a short filename substring. Use view=library for all folders, or parentId for one folder. For Office use kind=document id as documentId, kind=attachment id as attachmentId. Prefer a document when both exist. For localFile:true attachments, link the original with [filename](/api/v1/files/local-content?id=UUID), using the entry id. Use ![description] with that URL for inline images.',
    sideEffect: 'none' as const,
    parallelRead: true as const,
    schema: z
      .object({
        view: fileBrowseInputSchema.shape.view,
        parentId: z.string().optional(),
        query: z.string().optional(),
        type: z.enum(['all', 'document', 'attachment']).optional(),
        offset: z.number().int().min(0).optional()
      })
      .refine(
        (input) => !input.view || input.parentId === undefined,
        'Use view=library or parentId separately.'
      )
  },
  {
    id: 'files.read',
    title: '读取个人文件',
    description:
      'Read personal file metadata and a small text preview. For localFile:true attachments, link the original with [filename](/api/v1/files/local-content?id=UUID), using the entry id. Structured Office contents use the document authority.',
    sideEffect: 'none' as const,
    parallelRead: true as const,
    schema: z.object({ kind: z.enum(['document', 'attachment']), id: z.string() })
  },
  {
    id: 'files.manage',
    title: '管理个人文件',
    description:
      'Create txt/md files or folders, rename, copy, move, or soft-delete personal library entries. Copy also requires file reading. Project files and Office content editing use their own authorities.',
    sideEffect: 'external-unknown' as const,
    schema: z.object({ operation: fileOperation })
  }
];
