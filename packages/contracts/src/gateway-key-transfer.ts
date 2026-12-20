import { z } from 'zod';
import { classifyHost } from './browser-network-policy.js';

// The same origin receives the ticket and becomes the saved gateway. No paths or credentials.
export const gatewayKeyTransferSchema = z.strictObject({
  version: z.literal(1),
  origin: z
    .string()
    .max(320)
    .refine((value) => {
      try {
        const url = new URL(value);
        const host = url.hostname.replace(/\.$/, '');
        return (
          url.protocol === 'https:' &&
          url.origin === value &&
          classifyHost(host) !== 'loopback' &&
          !host.endsWith('.localhost')
        );
      } catch {
        return false;
      }
    }),
  ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  name: z.string().trim().min(1).max(128),
  expiresAt: z.iso.datetime()
});

export type GatewayKeyTransfer = z.infer<typeof gatewayKeyTransferSchema>;

const prefix = 'keeco-api-key:';

export function gatewayKeyTransferCode(transfer: GatewayKeyTransfer): string {
  return prefix + JSON.stringify(gatewayKeyTransferSchema.parse(transfer));
}

export function readGatewayKeyTransferCode(value: string): GatewayKeyTransfer | undefined {
  if (!value.startsWith(prefix)) return;
  if (value.length > 1600) throw new Error('Invalid gateway key transfer');
  return gatewayKeyTransferSchema.parse(JSON.parse(value.slice(prefix.length)));
}
