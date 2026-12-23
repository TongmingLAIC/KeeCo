import { z } from 'zod';
import { fileOperation } from './operations.js';
export const fileToolDefinitions = [
  {
    id: 'files.list',
    title: '浏览个人文件',
    description:
      'Browse the personal file library, not project workspace files. Discover authoritative IDs; never invent IDs.',
    sideEffect: 'none' as const,
    parallelRead: true as const,
    schema: z.object({
      parentId: z.string().optional(),
      query: z.string().optional(),
      type: z.enum(['all', 'document', 'attachment']).optional(),
      offset: z.number().int().min(0).optional()
    })
  },
  {
    id: 'files.read',
    title: '读取个人文件',
    description:
      'Read personal file metadata and a small text preview. Structured Office contents use the document authority.',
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
