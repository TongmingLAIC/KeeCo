import { createHash } from 'node:crypto';
import type { InteractionError } from '@keeco/interaction-contracts';

/**
 * Media admission — the gate every provider-emitted
 * image passes before it can reach a model or a user:
 *
 *   decode base64 (expansion-checked BEFORE buffering)
 *   → MIME allowlist, verified against magic bytes (declared ≠ sniffed = refuse)
 *   → byte budget on the decoded payload
 *   → pixel budget and decompression bound from the image HEADER (no full decode)
 *   → sha256 digest
 *   → write through the owner-scoped attachment port
 *   → modelContentParts referencing the owned attachment
 *
 * Raw base64 never becomes a model part and never lands in the run ledger:
 * the model sees the attachment reference, and access to the bytes goes
 * through the existing attachment authorization, per owner.
 */

/** Default decoded-payload budget: 1 MiB (base64 inflates ~4/3 on the wire). */
export const DEFAULT_MEDIA_MAX_BYTES = 1024 * 1024;
/** Default pixel budget — a 40 MP frame is beyond any UI observation need. */
export const DEFAULT_MEDIA_MAX_PIXELS = 40_000_000;
/** Default decompression bound: width × height × 4 bytes when fully decoded. */
export const DEFAULT_MEDIA_MAX_DECODED_BYTES = 192 * 1024 * 1024;

export const DEFAULT_ALLOWED_MEDIA_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp'
];

export interface MediaAdmissionLimits {
  readonly maxBytes: number;
  readonly maxPixels: number;
  readonly maxDecodedBytes: number;
  readonly allowedMimeTypes: readonly string[];
}

export function defaultMediaLimits(): MediaAdmissionLimits {
  return {
    maxBytes: DEFAULT_MEDIA_MAX_BYTES,
    maxPixels: DEFAULT_MEDIA_MAX_PIXELS,
    maxDecodedBytes: DEFAULT_MEDIA_MAX_DECODED_BYTES,
    allowedMimeTypes: DEFAULT_ALLOWED_MEDIA_TYPES
  };
}

/**
 * Owner-scoped attachment sink — production binds the existing attachment
 * service. Writes are attributed to the owning account/run; reads carry the
 * same owner check so a cross-account open refuses.
 */
export interface OwnedAttachmentPort {
  write(input: {
    ownerSubjectId: string;
    runId: string;
    mimeType: string;
    byteSize: number;
    digest: string;
    bytes: Uint8Array;
  }): Promise<{ attachmentId: string }>;
  open(input: {
    attachmentId: string;
    asSubjectId: string;
  }): Promise<
    { bytes: Uint8Array; mimeType: string; digest: string } | { refused: 'not-found' | 'not-owner' }
  >;
  /**
   * Best-effort owner-scoped removal (frame attachment reaping, §15 资源清
   * 理): soft-deletes the record so its blob refcount can drop. Optional —
   * planes without deletion simply keep attachments; the frame source treats
   * absence as "nothing to reap", never a failure.
   */
  remove?(input: { attachmentId: string; ownerSubjectId: string }): Promise<void>;
}

/**
 * The `modelContentParts` entry shape — exactly what the agent-protocol
 * `toolMediaParts` validator accepts: attachment-referenced media, never
 * inline bytes. Kept structural (no agent-protocol import) so the runtime
 * stays dependency-light; the execution-plane bridge validates the shape.
 */
export interface AdmittedMediaPart {
  readonly type: 'image';
  readonly source: {
    readonly kind: 'attachment';
    readonly attachmentId: string;
    readonly mediaType: string;
    readonly digest: string;
    readonly byteSize: number;
  };
}

export type MediaAdmissionResult =
  | {
      outcome: 'admitted';
      attachmentId: string;
      digest: string;
      byteSize: number;
      width: number;
      height: number;
      modelContentParts: AdmittedMediaPart[];
    }
  | { outcome: 'refused'; error: InteractionError };

function refused(message: string): MediaAdmissionResult {
  return {
    outcome: 'refused',
    error: {
      code: 'result_too_large',
      message,
      recovery: 'reconfigure',
      retryable: false
    }
  };
}

/** PNG: IHDR width/height, big-endian at fixed offsets. */
function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** GIF: logical screen size, little-endian at fixed offsets. */
function gifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 10) return null;
  const width = (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8);
  const height = (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8);
  return { width, height };
}

/** JPEG: scan segment markers to the first SOF frame. */
function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    // Skip 0xFF fill bytes permitted between markers by ISO/IEC 10918-1.
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset++]!;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    // SOF0..SOF15 except DHT (0xc4), DAC (0xcc) and JPG (0xc8) — none are frames.
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 7 > bytes.length) return null;
      return {
        height: view.getUint16(offset + 3),
        width: view.getUint16(offset + 5)
      };
    }
    if (offset + 2 > bytes.length) return null;
    const length = view.getUint16(offset);
    if (length < 2) return null;
    offset += length;
  }
  return null;
}

/** WebP: VP8 lossy keyframe / VP8L lossless / VP8X extended headers. */
function webpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  // The chunk fourcc is FOUR bytes: 'VP8 ' (lossy, trailing space), 'VP8L',
  // 'VP8X' — matching on three would collapse VP8L/VP8X into the keyframe
  // branch and read the wrong offsets.
  const tag = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (tag === 'VP8 ') {
    // Lossy keyframe (RFC 6386 §9.1): 3-byte sync code then exact 14-bit dims.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff
    };
  }
  if (tag === 'VP8L') {
    const bits = view.getUint32(21, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (tag === 'VP8X') {
    // Extended header: 24-bit canvas width/height minus one, little-endian.
    return { width: 1 + le24(bytes, 24), height: 1 + le24(bytes, 27) };
  }
  return null;
}

/** Little-endian 24-bit read at a fixed offset (length pre-checked). */
function le24(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16)) &
    0xffffff
  );
}

/** Magic-byte sniff: the declared MIME must match the actual container. */
function sniffMediaType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  )
    return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return 'image/webp';
  return null;
}

function dimensionsOf(
  mimeType: string,
  bytes: Uint8Array
): { width: number; height: number } | null {
  let dims: { width: number; height: number } | null;
  switch (mimeType) {
    case 'image/png':
      dims = pngDimensions(bytes);
      break;
    case 'image/jpeg':
      dims = jpegDimensions(bytes);
      break;
    case 'image/gif':
      dims = gifDimensions(bytes);
      break;
    case 'image/webp':
      dims = webpDimensions(bytes);
      break;
    default:
      return null;
  }
  return dims && dims.width > 0 && dims.height > 0 ? dims : null;
}

/** Encoded-image dimensions for a supported MIME type (null when unreadable). */
export function imageDimensions(
  mimeType: string,
  bytes: Uint8Array
): { width: number; height: number } | null {
  return dimensionsOf(mimeType, bytes);
}

/**
 * Admits one provider-emitted image. Every refusal is a precise, bounded
 * interaction error (`result_too_large` family — the payload exceeded an
 * admitted budget); no raw bytes or data URLs appear in messages.
 */
export async function admitMedia(input: {
  ownerSubjectId: string;
  runId: string;
  mimeType: string;
  /** Wire form providers emit (MCP image content): base64 without padding. */
  base64: string;
  attachments: OwnedAttachmentPort;
  limits?: MediaAdmissionLimits;
}): Promise<MediaAdmissionResult> {
  const limits = input.limits ?? defaultMediaLimits();
  // Expansion check BEFORE decoding: a >4/3·max payload is refused without
  // ever being buffered, so the gate itself cannot be the memory bomb.
  const maxBase64Length = Math.ceil((limits.maxBytes * 4) / 3) + 4;
  if (input.base64.length > maxBase64Length) {
    return refused(
      `base64 payload ${input.base64.length} chars exceeds the ${limits.maxBytes}-byte budget after inflation`
    );
  }
  if (!limits.allowedMimeTypes.includes(input.mimeType)) {
    return refused(`media type ${input.mimeType} is outside the admitted set`);
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(Buffer.from(input.base64, 'base64'));
  } catch {
    return refused('payload is not valid base64');
  }
  if (bytes.byteLength === 0) return refused('empty payload');
  if (bytes.byteLength > limits.maxBytes) {
    return refused(`decoded payload ${bytes.byteLength} bytes exceeds ${limits.maxBytes}`);
  }
  const sniffed = sniffMediaType(bytes);
  if (sniffed !== input.mimeType) {
    return refused(
      sniffed === null
        ? 'payload is not a recognized image container'
        : `declared ${input.mimeType} but payload is ${sniffed}`
    );
  }
  const dimensions = dimensionsOf(input.mimeType, bytes);
  if (!dimensions) return refused('image header unreadable');
  const pixels = dimensions.width * dimensions.height;
  if (pixels > limits.maxPixels) {
    return refused(
      `${dimensions.width}x${dimensions.height} exceeds the ${limits.maxPixels}-pixel budget`
    );
  }
  if (pixels * 4 > limits.maxDecodedBytes) {
    return refused(
      `${dimensions.width}x${dimensions.height} exceeds the decompression bound when decoded`
    );
  }
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const written = await input.attachments.write({
    ownerSubjectId: input.ownerSubjectId,
    runId: input.runId,
    mimeType: input.mimeType,
    byteSize: bytes.byteLength,
    digest,
    bytes
  });
  return {
    outcome: 'admitted',
    attachmentId: written.attachmentId,
    digest,
    byteSize: bytes.byteLength,
    width: dimensions.width,
    height: dimensions.height,
    modelContentParts: [
      {
        type: 'image',
        source: {
          kind: 'attachment',
          attachmentId: written.attachmentId,
          mediaType: input.mimeType,
          digest,
          byteSize: bytes.byteLength
        }
      }
    ]
  };
}
