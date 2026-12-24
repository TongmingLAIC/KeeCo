import { mobileFeishuRequest } from './mobile-feishu.js';
import { z } from 'zod';

const revisionDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const installationControl = {
  id: z.uuidv7(),
  expectedControlVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  reason: z.string().max(500).optional()
};
export const mobilePluginPayloads = {
  'feishu.personal': mobileFeishuRequest,
  'plugin.packages.list': z.union([
    z.null(),
    z.strictObject({ inventory: z.enum(['cordis', 'runtime-capabilities']) })
  ]),
  'plugin.installations.list': z.null(),
  'plugin.installations.inspect': z.strictObject({ id: z.uuidv7() }),
  'plugin.installations.control': z.discriminatedUnion('action', [
    z.strictObject({
      ...installationControl,
      action: z.literal('enable'),
      approvedDigest: revisionDigest.optional()
    }),
    z.strictObject({ ...installationControl, action: z.enum(['disable', 'revoke']) }),
    z.strictObject({
      ...installationControl,
      action: z.literal('upgrade'),
      targetPackageId: z.uuidv7()
    }),
    z.strictObject({
      action: z.literal('install'),
      builtin: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
      digest: revisionDigest,
      reinstallAfter: z.uuidv7().optional()
    })
  ]),
  'plugin.packages.code-approval': z.strictObject({
    id: z.uuidv7(),
    digest: revisionDigest,
    approved: z.boolean()
  })
};
export type MobilePluginOperation = keyof typeof mobilePluginPayloads;
