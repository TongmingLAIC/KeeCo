import { createHash } from 'node:crypto';

export * from './identity-records.js';

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
