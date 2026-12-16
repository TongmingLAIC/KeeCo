import { z } from 'zod';
import { fileBrowseInputSchema, fileEntrySchema } from './file-catalog.js';

export const mobileFilesPayloads = {
  'files.list': fileBrowseInputSchema.strict(),
  'files.get': fileEntrySchema.strict(),
  'files.version': z.strictObject({})
} as const;

export type MobileFilesOperation = keyof typeof mobileFilesPayloads;
