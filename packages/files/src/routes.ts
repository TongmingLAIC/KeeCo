import type { HostRoute } from '@keeco/contracts/host-route';
import { z } from 'zod';
import { FileError } from './operations.js';

const id = z.string().trim().min(1).max(128);
export const fileBrowseSchema = z.object({
  view: z.literal('library').optional(),
  parentId: id.optional(),
  query: z.string().max(200).default(''),
  type: z.enum(['all', 'document', 'attachment']).default('all'),
  offset: z.coerce.number().int().min(0).max(100000).default(0)
});
export const fileEntrySchema = z.object({ kind: z.enum(['attachment', 'document']), id });

/** The caller's own file catalog, already bound to the caller. */
export interface FileReadPort {
  list(input: z.infer<typeof fileBrowseSchema>): Promise<unknown>;
  get(input: z.infer<typeof fileEntrySchema>): Promise<unknown>;
}

export interface FileRouteContext {
  /**
   * Runs the read under the host's policy for the capability. Input is parsed
   * inside the read, so a refused caller never learns whether it was valid.
   */
  read<T>(
    capability: 'files.list' | 'files.read',
    action: (files: FileReadPort) => Promise<T>
  ): Promise<T>;
}

/** The refusal every host answers for a file failure it can name. */
export function fileRefusal(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof FileError)
    return { status: error.status, code: 'file_operation_failed', message: error.message };
  if (error instanceof z.ZodError)
    return { status: 400, code: 'file_operation_failed', message: '目录或文件参数无效' };
  throw error;
}

export const listFilesRoute = {
  method: 'GET',
  path: '/api/v1/files',
  operation: 'files.list' as const,
  handler: (ctx, { query }) =>
    ctx.read('files.list', (files) => files.list(fileBrowseSchema.parse(query)))
} satisfies HostRoute<FileRouteContext>;

export const getFileRoute = {
  method: 'GET',
  path: '/api/v1/files/entry',
  operation: 'files.get' as const,
  handler: (ctx, { query }) =>
    ctx.read('files.read', (files) => files.get(fileEntrySchema.parse(query)))
} satisfies HostRoute<FileRouteContext>;

export const fileReadRoutes = [listFilesRoute, getFileRoute];
