import { z } from 'zod';

export const pluginPackageSelection =
  /^((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(?:\/([a-z0-9][a-z0-9-]*))?$/;
const packageKey = z.string().max(214).regex(pluginPackageSelection);
const range = z.string().max(256).regex(/\S/);

export const pluginCapabilityRequirementSchema = z.strictObject({
  kind: z.enum(['service', 'connector', 'tool', 'session', 'application']),
  id: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/),
  version: range,
  packageKey: packageKey.optional(),
  optional: z.boolean().optional()
});
export type PluginCapabilityRequirement = z.infer<typeof pluginCapabilityRequirementSchema>;
export const pluginCapabilityRequirementsSchema = z
  .array(pluginCapabilityRequirementSchema)
  .max(256)
  .refine(
    (rows) => new Set(rows.map(({ kind, id }) => kind + ':' + id)).size === rows.length,
    '能力要求重复'
  );

const client = z.strictObject({ id: packageKey, version: range, optional: z.boolean().optional() });
export type PluginClientRequirement = z.infer<typeof client>;
export const pluginClientRequirementsSchema = z
  .array(client)
  .max(128)
  .refine((rows) => new Set(rows.map(({ id }) => id)).size === rows.length, '客户端模块要求重复');
