import { z } from 'zod';

export const localPathQuery = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(180)
    .regex(/^[^./\\\p{Cc}][^/\\\p{Cc}]*$/u),
  kind: z.enum(['file', 'directory']).optional()
});
export type LocalPathQuery = z.infer<typeof localPathQuery>;
