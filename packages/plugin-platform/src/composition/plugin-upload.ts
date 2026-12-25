import { StandardPluginError } from '../standard-types.js';
import { z } from 'zod';

export const pluginFilesSchema = z
  .array(
    z.strictObject({ path: z.string().min(1).max(1024), contentBase64: z.string().max(11184812) })
  )
  .min(1)
  .max(4096);

export function decodePluginFiles(files: z.infer<typeof pluginFilesSchema>) {
  return files.map((file) => {
    const bytes = Buffer.from(file.contentBase64, 'base64');
    if (bytes.toString('base64') !== file.contentBase64)
      throw new StandardPluginError('invalid_package', 'Non-canonical base64');
    return { path: file.path, content: Uint8Array.from(bytes) };
  });
}
