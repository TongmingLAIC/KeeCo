import { z } from 'zod';

const fileId = z.string().trim().min(1).max(128);

export const fileBrowseInputSchema = z.object({
  view: z.literal('library').optional(),
  parentId: fileId.optional(),
  query: z.string().max(200).default(''),
  type: z.enum(['all', 'document', 'attachment']).default('all'),
  offset: z.number().int().min(0).max(100_000).default(0)
});
export const fileEntrySchema = z.object({ kind: z.enum(['attachment', 'document']), id: fileId });
