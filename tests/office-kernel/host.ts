import type { KernelHost } from '../../packages/office-kernel/src/host.js';
import { createNodeHost } from '../../packages/office-kernel/src/node-host.js';

/** Bounded Node host: sha256 via node:crypto, inflate capped at MAX_PART_BYTES. */
export const testHost: KernelHost = createNodeHost();

/** Runs a rejection case and returns the thrown error for code/message asserts. */
export function capture<T>(fn: () => T): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw, but it returned normally');
}
