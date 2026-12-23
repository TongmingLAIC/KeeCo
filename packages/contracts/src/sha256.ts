/**
 * Portable SHA-256 (phase 5b, 2026-10-23).
 *
 * One shared implementation for every runtime: `@noble/hashes` (audited,
 * dependency-free, Node-builtin-free) over the standard `TextEncoder`. The
 * output is byte-identical to Node's
 * `createHash('sha256').update(text, 'utf8').digest('hex')` — the parity is
 * pinned by tests that compare both implementations on the same inputs.
 *
 * Purpose: the portability seams in `@keeco/agent-runtime`,
 * `@keeco/agent-protocol` and `@keeco/session` use this as their FALLBACK
 * hash default, so consumers importing those packages' SOURCE files
 * directly (no barrel → no Node default installed) still get correct,
 * deterministic digests without any Node builtin in the module graph. The
 * mobile trusted bundle installs the NATIVE crypto facility over the same
 * port; Node barrels install `node:crypto`. All three produce the same
 * bytes.
 */
// Deep import with the explicit .js subpath: the installed @noble/hashes
// (2.4.0) exports map lists ONLY './sha2.js' (no extensionless './sha2').
import { sha256 } from '@noble/hashes/sha2.js';

const HEX_DIGITS: readonly string[] = [
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  'a',
  'b',
  'c',
  'd',
  'e',
  'f'
];

type NativeHash = (data: string | Uint8Array) => string;

/** Node's own digest where the host has one; browsers and mobile bundles have none. */
const nativeHash: NativeHash | undefined = (() => {
  const host = (
    globalThis as {
      process?: {
        getBuiltinModule?(id: string):
          | {
              createHash(name: 'sha256'): {
                update(data: string | Uint8Array): { digest(encoding: 'hex'): string };
              };
            }
          | undefined;
      };
    }
  ).process;
  const crypto = host?.getBuiltinModule?.('node:crypto');
  return crypto && ((data) => crypto.createHash('sha256').update(data).digest('hex'));
})();

export function sha256Hex(text: string): string {
  if (nativeHash) return nativeHash(text);
  return sha256BytesHex(new TextEncoder().encode(text));
}

/** Hex SHA-256 of raw bytes — the byte form of {@link sha256Hex} (phase 5d). */
export function sha256BytesHex(bytes: Uint8Array): string {
  if (nativeHash) return nativeHash(bytes);
  const digest = sha256(bytes);
  let hex = '';
  for (const byte of digest) {
    hex += HEX_DIGITS[byte >>> 4]!;
    hex += HEX_DIGITS[byte & 0x0f]!;
  }
  return hex;
}

/** Streaming form of the same audited SHA-256 implementation. */
export function createSha256Hasher() {
  const hash = sha256.create();
  return {
    update(bytes: Uint8Array) {
      hash.update(bytes);
    },
    digestHex() {
      return Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
  };
}
