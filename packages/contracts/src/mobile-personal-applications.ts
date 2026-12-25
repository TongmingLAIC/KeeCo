import { z } from 'zod';
const id = z.uuid({ version: 'v7' }).refine((v) => v === v.toLowerCase());
export const mobilePersonalPayloads = {
  'notification.list': z.strictObject({ limit: z.number().int().min(0).max(50).default(20) }),
  'notification.read': z.strictObject({ id })
};
export type MobilePersonalOperation = keyof typeof mobilePersonalPayloads;
