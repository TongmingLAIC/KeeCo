import { z } from 'zod';
/** Immutable foreign history. It creates no input, approval, lease, goal or Run. */
export const sessionImportOriginSchema = z.strictObject({
  version: z.literal(1),
  sourceDeviceId: z.uuidv7(),
  sourceSessionId: z.uuidv7(),
  sourceVersion: z.number().int().positive(),
  sourceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  context: z
    .array(
      z.strictObject({
        role: z.enum(['input', 'agent', 'summary', 'notice']),
        text: z.string().max(1000000),
        inputId: z.null(),
        summarySource: z
          .strictObject({
            sessionId: z.string().min(1).max(2048),
            itemId: z.string().min(1).max(2048),
            fingerprint: z.string().min(1).max(2048)
          })
          .optional(),
        attachmentVersionIds: z.array(z.uuidv7()).max(64).optional()
      })
    )
    .max(2000)
});
export type SessionImportOrigin = z.infer<typeof sessionImportOriginSchema>;

/** Original artifact references. A Session grant conveys references, never byte permission. */
export const sessionContentReferenceSchema = z.strictObject({
  resourceId: z.uuidv7(),
  resourceVersion: z.literal(1),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  name: z.string().max(2000),
  mediaType: z.string().max(256)
});
export const sessionContentSnapshotSchema = z
  .strictObject({
    version: z.literal(1),
    resourceKind: z.literal('session'),
    resourceId: z.uuidv7(),
    revision: z.number().int().positive(),
    title: z.string().max(2000),
    context: sessionImportOriginSchema.shape.context,
    contentRefs: z.array(sessionContentReferenceSchema).max(64).default([])
  })
  .superRefine((value, ctx) => {
    const ids = new Set(value.contentRefs.map((ref) => ref.resourceId));
    if (
      ids.size !== value.contentRefs.length ||
      value.context.some((section) => section.attachmentVersionIds?.some((id) => !ids.has(id)))
    )
      ctx.addIssue({ code: 'custom', message: '会话附件引用不完整' });
  });
export type SessionContentReference = z.infer<typeof sessionContentReferenceSchema>;
