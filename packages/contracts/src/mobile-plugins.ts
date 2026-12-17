import { z } from 'zod';

export const mobilePluginPayloads = {
  'plugin.packages.list': z.union([z.null(), z.strictObject({ inventory: z.literal('cordis') })]),
  'plugin.installations.list': z.null(),
  'plugin.installations.inspect': z.strictObject({ id: z.uuidv7() }),
  'plugin.installations.control': z.union([
    z.strictObject({
      id: z.uuidv7(),
      action: z.enum(['enable', 'disable', 'revoke']),
      expectedControlVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      reason: z.string().max(500).optional()
    }),
    z.strictObject({
      action: z.literal('install'),
      builtin: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
      digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u)
    })
  ]),
  'plugin.packages.code-approval': z.strictObject({
    id: z.uuidv7(),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    approved: z.boolean()
  })
};
export type MobilePluginOperation = keyof typeof mobilePluginPayloads;
