/**
 * Portable base64url + UTF-8 codec (phase 5d, 2026-10-23).
 *
 * The ONE shared codec for cursor/payload text that previously went through
 * Node's `Buffer` — hand-rolled to produce the EXACT same bytes (UTF-8 via
 * TextEncoder, RFC 4648 §5 alphabet, no padding) so values issued by any
 * runtime round-trip in any other, with no Node builtin in the graph. Parity
 * is pinned by tests comparing against Buffer directly (the sqlite cursor
 * suites); decoding uses the NARROW pure port `decodeUtf8Bytes` —
 * byte-identical to `Buffer.toString('utf8')` — so no TextDecoder dependency
 * exists (a bare realm has none, and no lossy global is ever installed).
 *
 * `decodeBase64UrlBytes` reports an invalid character as `null` instead of
 * throwing: the CALLER owns the typed error (the sqlite cursor codec raises
 * its domain `SessionError`), so this module stays domain-free.
 */
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function encodeBase64UrlBytes(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index]!;
    const b1 = bytes[index + 1];
    const b2 = bytes[index + 2];
    out += BASE64URL_ALPHABET[b0 >>> 2]!;
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >>> 4)]!;
    if (b1 === undefined) break;
    out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >>> 6)]!;
    if (b2 === undefined) break;
    out += BASE64URL_ALPHABET[b2 & 0x3f]!;
  }
  return out;
}

export function decodeBase64UrlBytes(text: string): Uint8Array | null {
  const lookup = new Map<string, number>();
  for (let index = 0; index < BASE64URL_ALPHABET.length; index += 1) {
    lookup.set(BASE64URL_ALPHABET[index]!, index);
  }
  const clean = text.replace(/=+$/u, '');
  const bytes = new Uint8Array(Math.floor((clean.length * 6) / 8));
  let buffer = 0;
  let bits = 0;
  let position = 0;
  for (const char of clean) {
    const value = lookup.get(char);
    if (value === undefined) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[position] = (buffer >>> bits) & 0xff;
      position += 1;
    }
  }
  return bytes;
}

/** TextEncoder is universal on Node ≥ 11 and installed by the trusted bundle. */
export const utf8Codec = (): {
  encode(text: string): Uint8Array;
  decode(bytes: Uint8Array): string;
} => {
  const encoder = new TextEncoder();
  return {
    encode: (text) => encoder.encode(text),
    decode: (bytes) => decodeUtf8Bytes(bytes)
  };
};

/** base64url of a UTF-8 string — the exact bytes `Buffer.from(s,'utf8').toString('base64url')` produced. */
export const encodeBase64UrlText = (text: string): string =>
  encodeBase64UrlBytes(utf8Codec().encode(text));
