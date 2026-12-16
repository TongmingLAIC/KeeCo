/**
 * Narrow pure base64 codec (phase 5d, 2026-10-23).
 *
 * Standard-alphabet encode/decode without a Node `Buffer`, for provider
 * adapter paths (inline audio parts) that previously called
 * `Buffer.from(text, 'base64')` / `buffer.toString('base64')`. Decode follows
 * Node's LENIENT rules so byte output is identical: BOTH the standard and the
 * URL-safe alphabets are accepted (mixed, exactly like Node), characters
 * outside them are skipped, the FIRST `=` terminates the input (Node never
 * resumes after padding — `Zg==AAAA` decodes to just `f`), and a trailing
 * partial group yields the bytes its leading 6-bit units fully determine
 * (2 units → 1 byte, 3 units → 2 bytes; 1 trailing unit determines nothing
 * and is dropped). Encode always emits standard padding.
 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const UNIT_VALUES = new Int16Array(128).fill(-1);
for (let index = 0; index < ALPHABET.length; index += 1)
  UNIT_VALUES[ALPHABET.charCodeAt(index)] = index;
// Node's base64 decoder accepts the URL-safe alphabet interchangeably.
UNIT_VALUES['-'.charCodeAt(0)] = 62;
UNIT_VALUES['_'.charCodeAt(0)] = 63;

export function decodeBase64Text(text: string): Uint8Array {
  const padding = text.indexOf('=');
  const end = padding < 0 ? text.length : padding;
  // Count before allocating: embedded bundles can contain millions of units.
  let units = 0;
  for (let i = 0; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code < 128 && UNIT_VALUES[code]! >= 0) units++;
  }
  const out = new Uint8Array(Math.floor((units * 3) / 4));
  let bits = 0;
  let pending = 0;
  let offset = 0;
  for (let i = 0; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code >= 128) continue;
    const value = UNIT_VALUES[code]!;
    if (value < 0) continue;
    pending = (pending << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset++] = pending >>> bits;
    }
  }
  return out;
}

export function encodeBase64Text(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index]!;
    const b1 = index + 1 < bytes.length ? bytes[index + 1]! : null;
    const b2 = index + 2 < bytes.length ? bytes[index + 2]! : null;
    out += ALPHABET[b0 >> 2];
    out += ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === null ? '=' : ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === null ? '=' : ALPHABET[b2 & 0x3f];
  }
  return out;
}
