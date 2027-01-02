import { z } from 'zod';

/** Read-only formats for immutable session bindings. */
const appEntityIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

export const appPackagePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !/[\\:%]/.test(value) &&
      [...value].every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127
      ) &&
      value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    '期望不含路径穿越或编码分隔符的相对包路径'
  );

const appKeySchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);

export const appInvocationReferenceSchema = z.strictObject({
  kind: z.literal('invocation'),
  installationId: appEntityIdSchema,
  versionId: appEntityIdSchema,
  componentKey: appKeySchema,
  controlRevision: z.number().int().positive(),
  revisionId: appEntityIdSchema,
  capabilityId: appEntityIdSchema
});
export type AppInvocationCapabilityReference = z.infer<typeof appInvocationReferenceSchema>;

/** Trusted, immutable presentation captured from the selected version. These
 * fields describe a past selection; they never authorize another invocation. */
export const appCapabilityDisplaySchema = z.strictObject({
  appId: appEntityIdSchema,
  name: z.string().min(1).max(160),
  version: z.string().min(1).max(120),
  capabilityTitle: z.string().min(1).max(160)
});
export type AppCapabilityDisplay = z.infer<typeof appCapabilityDisplaySchema>;

const appSessionSnapshotSchema = z.strictObject({
  appId: appEntityIdSchema,
  installationId: appEntityIdSchema,
  versionId: appEntityIdSchema,
  revisionId: appEntityIdSchema,
  name: z.string().min(1).max(160),
  version: z.string().min(1).max(120),
  capabilities: z
    .array(
      z.strictObject({
        id: appEntityIdSchema,
        title: z.string().min(1).max(160)
      })
    )
    .min(1)
    .max(1000)
});
export const appSessionSnapshotsSchema = z.array(appSessionSnapshotSchema).max(32);
export type AppSessionSnapshot = z.infer<typeof appSessionSnapshotSchema>;
