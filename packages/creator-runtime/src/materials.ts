import { z } from 'zod';

/** Bounded text supplied in the authorized conversation. No paths, URLs or
 * resource IDs are dereferenced by a Creator on the model's authority. */
export const creatorReferenceMaterials = z
  .array(
    z.strictObject({
      title: z.string().trim().min(1).max(200),
      content: z.string().trim().min(1).max(8000)
    })
  )
  .max(8);
