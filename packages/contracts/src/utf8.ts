/**
 * Narrow pure UTF-8 decode port (phase 5b R1B, 2026-10-23).
 *
 * This is a DELIBERATELY NARROW port, not a TextDecoder polyfill: it accepts
 * exactly a `Uint8Array` of complete UTF-8 bytes and returns the decoded
 * string. It claims NONE of the WHATWG TextDecoder surface — no options, no
 * streaming state, no ArrayBuffer/DataView/TypedArray-variety inputs, and no
 * BOM handling. A caller needing those must use the host's real TextDecoder;
 * passing anything outside this port's shape is a caller bug (the signature
 * refuses it statically, and no global is ever installed).
 *
 * Semantics it DOES guarantee, pinned by parity tests:
 *  - identical output to Node's `Buffer.toString('utf8')` (which, like this
 *    port, does NOT strip a leading BOM);
 *  - invalid or truncated sequences decode to U+FFFD following the WHATWG
 *    "maximal subpart" rule — the failing continuation byte is reprocessed
 *    as a potential new sequence start, and a truncated tail yields exactly
 *    one replacement character.
 *
 * Purpose: the sessions store's list-cursor codec previously decoded with
 * `Buffer.from(cursor, 'base64url').toString('utf8')`; this port reproduces
 * those exact bytes without any Node builtin, for the mobile trusted closure.
 */

const REPLACEMENT = 0xfffd;

export function decodeUtf8Bytes(bytes: Uint8Array): string {
  let out = '';
  let codePoint = 0;
  let needed = 0;
  let lower = 0x80;
  let upper = 0xbf;
  const emit = (point: number): void => {
    if (point <= 0xffff) {
      out += String.fromCharCode(point);
    } else {
      point -= 0x10000;
      out += String.fromCharCode(0xd800 + (point >> 10), 0xdc00 + (point & 0x3ff));
    }
  };
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if (needed === 0) {
      if (byte <= 0x7f) {
        emit(byte);
      } else if (byte >= 0xc2 && byte <= 0xdf) {
        needed = 1;
        codePoint = byte & 0x1f;
      } else if (byte >= 0xe0 && byte <= 0xef) {
        needed = 2;
        codePoint = byte & 0x0f;
        lower = byte === 0xe0 ? 0xa0 : 0x80;
        upper = byte === 0xed ? 0x9f : 0xbf;
      } else if (byte >= 0xf0 && byte <= 0xf4) {
        needed = 3;
        codePoint = byte & 0x07;
        lower = byte === 0xf0 ? 0x90 : 0x80;
        upper = byte === 0xf4 ? 0x8f : 0xbf;
      } else {
        emit(REPLACEMENT);
      }
      continue;
    }
    if (byte < lower || byte > upper) {
      // The failing byte may itself start a valid sequence: emit one
      // replacement for the truncated prefix and REPROCESS this byte.
      emit(REPLACEMENT);
      needed = 0;
      lower = 0x80;
      upper = 0xbf;
      index -= 1;
      continue;
    }
    lower = 0x80;
    upper = 0xbf;
    codePoint = (codePoint << 6) | (byte & 0x3f);
    needed -= 1;
    if (needed === 0) emit(codePoint);
  }
  if (needed > 0) emit(REPLACEMENT);
  return out;
}

/**
 * Incremental UTF-8 decoding core (phase 5d, 2026-10-23): the SAME state
 * machine and replacement semantics as `decodeUtf8Bytes`, with the decoder
 * state CARRIED between pushes so a byte sequence split across chunks decodes
 * exactly as it would whole. `push` never emits a replacement for a truncated
 * TAIL (more bytes may follow); `finish` closes the stream and emits the one
 * trailing replacement an incomplete sequence deserves. With `{ fatal: true }`
 * an ill-formed sequence is a TypeError instead — raised at the push/finish
 * whose bytes complete-or-foreclose the sequence, exactly like the WHATWG
 * TextDecoder's fatal mode (a truncated TAIL at `push` is still legal: more
 * bytes may follow). This is the decoding heart the mobile trusted realm's
 * TextDecoder standard facility is built on — it installs no global and
 * claims nothing beyond these two functions.
 */
export interface Utf8StreamDecoder {
  push(bytes: Uint8Array): string;
  finish(): string;
}

export function createUtf8StreamDecoder(options?: { fatal?: boolean }): Utf8StreamDecoder {
  const fatal = options?.fatal === true;
  let codePoint = 0;
  let needed = 0;
  let lower = 0x80;
  let upper = 0xbf;
  let out = '';
  const emit = (point: number): void => {
    if (point <= 0xffff) {
      out += String.fromCharCode(point);
    } else {
      point -= 0x10000;
      out += String.fromCharCode(0xd800 + (point >> 10), 0xdc00 + (point & 0x3ff));
    }
  };
  const malformed = (): void => {
    if (fatal) {
      // Recovery is part of the fatal contract: the TypeError discards THIS
      // call's output, and the decoder must be left clean (no stale buffered
      // text, no dangling partial sequence) so the NEXT push/finish starts a
      // fresh decode with the same semantics — never resurfacing bytes from
      // the already-failed call.
      needed = 0;
      out = '';
      throw new TypeError('the encoded data is not valid UTF-8');
    }
    emit(REPLACEMENT);
  };
  return {
    push(bytes: Uint8Array): string {
      for (let index = 0; index < bytes.length; index += 1) {
        const byte = bytes[index]!;
        if (needed === 0) {
          if (byte <= 0x7f) {
            // Bound the argument count on embedded engines, even for long JSON lines.
            const start = index;
            const end = Math.min(start + 1024, bytes.length);
            while (index + 1 < end && bytes[index + 1]! <= 0x7f) index++;
            if (index - start < 8) {
              for (let i = start; i <= index; i++) emit(bytes[i]!);
            } else {
              out += String.fromCharCode(...bytes.subarray(start, index + 1));
            }
          } else if (byte >= 0xc2 && byte <= 0xdf) {
            needed = 1;
            codePoint = byte & 0x1f;
          } else if (byte >= 0xe0 && byte <= 0xef) {
            needed = 2;
            codePoint = byte & 0x0f;
            lower = byte === 0xe0 ? 0xa0 : 0x80;
            upper = byte === 0xed ? 0x9f : 0xbf;
          } else if (byte >= 0xf0 && byte <= 0xf4) {
            needed = 3;
            codePoint = byte & 0x07;
            lower = byte === 0xf0 ? 0x90 : 0x80;
            upper = byte === 0xf4 ? 0x8f : 0xbf;
          } else {
            malformed();
          }
          continue;
        }
        if (byte < lower || byte > upper) {
          malformed();
          needed = 0;
          lower = 0x80;
          upper = 0xbf;
          index -= 1;
          continue;
        }
        lower = 0x80;
        upper = 0xbf;
        codePoint = (codePoint << 6) | (byte & 0x3f);
        needed -= 1;
        if (needed === 0) emit(codePoint);
      }
      const text = out;
      out = '';
      return text;
    },
    finish(): string {
      if (needed > 0) {
        needed = 0;
        malformed();
      }
      const text = out;
      out = '';
      return text;
    }
  };
}

/**
 * Truncate `text` to at most `max` UTF-16 code units without splitting a
 * surrogate pair. `String.prototype.slice` counts code units, so slicing at a
 * boundary that falls inside an astral character (emoji, CJK extension)
 * leaves an unpaired high surrogate that renders as U+FFFD (�) and ends up
 * persisted or serialized as-is. When the cut would land between a pair, the
 * whole pair is dropped, so the result never ends in a lone surrogate.
 */
export function truncateText(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * Byte length of `text`'s UTF-8 encoding — the exact number
 * `Buffer.byteLength(text, 'utf8')` / `new TextEncoder().encode(text).length`
 * reports, computed without allocating the encoded bytes. Lone surrogates
 * encode as U+FFFD (3 bytes), matching the TextEncoder contract the
 * WHATWG encoders follow.
 */
export function utf8ByteLength(text: string): number {
  let length = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) {
      length += 1;
    } else if (code <= 0x7ff) {
      length += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // A high surrogate: 4 bytes only when a matching low surrogate follows;
      // otherwise it is a lone surrogate and encodes as U+FFFD (3 bytes).
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        length += 4;
      } else {
        length += 3;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // An unpaired low surrogate: U+FFFD.
      length += 3;
    } else {
      length += 3;
    }
  }
  return length;
}
