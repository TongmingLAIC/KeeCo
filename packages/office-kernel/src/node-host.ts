import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { MAX_PART_BYTES, type KernelHost } from './host.js';
import { OfficeError } from './protocol.js';

const METHOD_DEFLATE = 8;

export interface NodeHostOptions {
  /**
   * Caller-approved asset bytes keyed by asset id. `insertImage` can only
   * consume ids present in this map; the host never touches files or URLs.
   */
  approvedAssets?: ReadonlyMap<string, Uint8Array>;
}

/**
 * Node adapter for the pure kernel's {@link KernelHost}. Uses only built-in
 * crypto/zlib. Inflate is bounded by MAX_PART_BYTES during decompression so a
 * lying ZIP header cannot make the process allocate beyond the per-part budget
 * before the kernel's length and CRC checks run.
 */
export function createNodeHost(options: NodeHostOptions = {}): KernelHost {
  return {
    sha256(data) {
      return createHash('sha256').update(data).digest('hex');
    },
    inflate(data, method) {
      if (method !== METHOD_DEFLATE) {
        throw new Error(`Unsupported zip compression method ${method}.`);
      }
      return new Uint8Array(inflateRawSync(data, { maxOutputLength: MAX_PART_BYTES }));
    },
    asset(id) {
      const bytes = options.approvedAssets?.get(id);
      if (!bytes) {
        throw new OfficeError(
          'permissionDenied',
          `Asset ${id} is not in the caller-approved asset map.`
        );
      }
      return bytes;
    },
    themePackage(id) {
      return new Uint8Array(readFileSync(new URL(`../themes/${id}.pptx`, import.meta.url)));
    }
  };
}
