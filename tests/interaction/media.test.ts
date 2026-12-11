import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  admitMedia,
  defaultMediaLimits,
  imageDimensions,
  type OwnedAttachmentPort
} from '@keeco/interaction-runtime';

/**
 * WP04 media admission — base64 expansion is refused
 * before buffering; the declared MIME must match the magic bytes; pixel and
 * decompression budgets are enforced from headers without a full decode;
 * bytes land only in the owner-scoped attachment store; model parts carry
 * attachment references, never inline payloads; cross-account reads refuse.
 */
describe('WP04 media admission', () => {
  const OWNER_A = '0192f6a1-2b3c-7d4e-9a1b-3c4d5e6f7a81';
  const OWNER_B = '0192f6a1-2b3c-7d4e-ab2c-4d5e6f7a8192';
  const RUN_ID = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8192';

  /** Owner-attributing in-memory attachment sink (the port's contract). */
  function memoryAttachments(): OwnedAttachmentPort & { writes: number } {
    const rows = new Map<
      string,
      { ownerSubjectId: string; mimeType: string; digest: string; bytes: Uint8Array }
    >();
    let writes = 0;
    return {
      get writes() {
        return writes;
      },
      async write(input) {
        writes += 1;
        const attachmentId = newEntityId();
        rows.set(attachmentId, {
          ownerSubjectId: input.ownerSubjectId,
          mimeType: input.mimeType,
          digest: input.digest,
          bytes: input.bytes
        });
        return { attachmentId };
      },
      async open(input) {
        const row = rows.get(input.attachmentId);
        if (!row) return { refused: 'not-found' };
        if (row.ownerSubjectId !== input.asSubjectId) return { refused: 'not-owner' };
        return { bytes: row.bytes, mimeType: row.mimeType, digest: row.digest };
      }
    };
  }

  /** Minimal PNG container: magic + IHDR(width,height) — enough for header parsing. */
  function pngBytes(width: number, height: number): Buffer {
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
    header.writeUInt32BE(13, 8);
    header.write('IHDR', 12, 'ascii');
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    header[24] = 8; // bit depth
    header[25] = 0; // grayscale
    // 26..29 compression/filter/interlace + CRC placeholder — never verified here.
    return header;
  }

  /** Minimal JPEG: SOI + SOF0 with the frame dimensions. */
  function jpegBytes(width: number, height: number): Buffer {
    const frame = Buffer.alloc(14);
    frame[0] = 0xff;
    frame[1] = 0xd8; // SOI
    frame[2] = 0xff;
    frame[3] = 0xc0; // SOF0
    frame.writeUInt16BE(11, 4); // segment length
    frame[6] = 8; // precision
    frame.writeUInt16BE(height, 7);
    frame.writeUInt16BE(width, 9);
    frame[11] = 1; // components
    return frame;
  }

  /** Minimal GIF89a: header + logical screen size. */
  function gifBytes(width: number, height: number): Buffer {
    const frame = Buffer.alloc(13);
    frame.write('GIF89a', 0, 'ascii');
    frame.writeUInt16LE(width, 6);
    frame.writeUInt16LE(height, 8);
    return frame;
  }

  /** Minimal WebP VP8X: RIFF/WEBP + extended header canvas size. */
  function webpBytes(width: number, height: number): Buffer {
    const frame = Buffer.alloc(30);
    frame.write('RIFF', 0, 'ascii');
    frame.writeUInt32LE(18, 4);
    frame.write('WEBP', 8, 'ascii');
    frame.write('VP8X', 12, 'ascii');
    frame.writeUInt32LE(10, 16);
    frame[20] = 0; // flags
    frame.writeUIntLE(width - 1, 24, 3);
    frame.writeUIntLE(height - 1, 27, 3);
    return frame;
  }

  it('admits a small PNG into an owned attachment and returns attachment-referenced model parts', async () => {
    const attachments = memoryAttachments();
    const payload = pngBytes(320, 200);
    const result = await admitMedia({
      ownerSubjectId: OWNER_A,
      runId: RUN_ID,
      mimeType: 'image/png',
      base64: payload.toString('base64'),
      attachments
    });
    if (result.outcome !== 'admitted') throw new Error(result.error.message);
    expect(result.width).toBe(320);
    expect(result.height).toBe(200);
    expect(result.byteSize).toBe(payload.byteLength);
    const digest = `sha256:${createHash('sha256').update(payload).digest('hex')}`;
    expect(result.digest).toBe(digest);
    expect(result.modelContentParts).toEqual([
      {
        type: 'image',
        source: {
          kind: 'attachment',
          attachmentId: result.attachmentId,
          mediaType: 'image/png',
          digest,
          byteSize: payload.byteLength
        }
      }
    ]);
    expect(attachments.writes).toBe(1);
    // The owner reads their own bytes back byte-identical.
    const opened = await attachments.open({
      attachmentId: result.attachmentId,
      asSubjectId: OWNER_A
    });
    if ('refused' in opened) throw new Error(opened.refused);
    expect(Buffer.from(opened.bytes).equals(payload)).toBe(true);
  });

  it('refuses a base64 payload whose inflation exceeds the default 1 MiB budget — before buffering', async () => {
    const attachments = memoryAttachments();
    const limits = defaultMediaLimits();
    // ~1.5 MiB decoded: legal base64 characters, far past every budget.
    const inflated = 'A'.repeat(Math.ceil((limits.maxBytes * 3) / 2) * 4);
    const result = await admitMedia({
      ownerSubjectId: OWNER_A,
      runId: RUN_ID,
      mimeType: 'image/png',
      base64: inflated,
      attachments
    });
    expect(result).toMatchObject({
      outcome: 'refused',
      error: { code: 'result_too_large', recovery: 'reconfigure' }
    });
    expect(attachments.writes).toBe(0);
  });

  it('refuses when the declared MIME does not match the actual container', async () => {
    const attachments = memoryAttachments();
    const result = await admitMedia({
      ownerSubjectId: OWNER_A,
      runId: RUN_ID,
      mimeType: 'image/jpeg',
      base64: pngBytes(100, 100).toString('base64'),
      attachments
    });
    expect(result).toMatchObject({ outcome: 'refused' });
    if (result.outcome === 'refused') expect(result.error.message).toContain('image/png');
    const outside = await admitMedia({
      ownerSubjectId: OWNER_A,
      runId: RUN_ID,
      mimeType: 'image/bmp',
      base64: 'AAAA',
      attachments
    });
    expect(outside).toMatchObject({ outcome: 'refused' });
    expect(attachments.writes).toBe(0);
  });

  it('refuses a decompression bomb: tiny file, header claims an over-budget canvas', async () => {
    const attachments = memoryAttachments();
    // 20000x20000 = 400M pixels in a 33-byte file — header-only parsing must
    // catch it without ever decoding the (here absent) scanlines.
    const bomb = await admitMedia({
      ownerSubjectId: OWNER_A,
      runId: RUN_ID,
      mimeType: 'image/png',
      base64: pngBytes(20_000, 20_000).toString('base64'),
      attachments
    });
    expect(bomb).toMatchObject({
      outcome: 'refused',
      error: { code: 'result_too_large' }
    });
    expect(attachments.writes).toBe(0);
    // Inside the pixel budget but past a tighter decompression bound.
    const tight = await admitMedia({
      ownerSubjectId: OWNER_A,
      runId: RUN_ID,
      mimeType: 'image/png',
      base64: pngBytes(4000, 4000).toString('base64'),
      attachments,
      limits: { ...defaultMediaLimits(), maxDecodedBytes: 16 * 1024 * 1024 }
    });
    expect(tight).toMatchObject({ outcome: 'refused' });
    expect(attachments.writes).toBe(0);
  });

  it('parses JPEG, GIF and WebP headers for the same budgets', async () => {
    const attachments = memoryAttachments();
    for (const [mimeType, payload] of [
      ['image/jpeg', jpegBytes(640, 480)],
      ['image/gif', gifBytes(640, 480)],
      ['image/webp', webpBytes(640, 480)]
    ] as const) {
      const result = await admitMedia({
        ownerSubjectId: OWNER_A,
        runId: RUN_ID,
        mimeType,
        base64: payload.toString('base64'),
        attachments
      });
      if (result.outcome !== 'admitted') throw new Error(`${mimeType}: ${result.error.message}`);
      expect(result.width).toBe(640);
      expect(result.height).toBe(480);
    }
    expect(attachments.writes).toBe(3);
  });

  it('cross-account access to the owned attachment is refused (A11)', async () => {
    const attachments = memoryAttachments();
    const admitted = await admitMedia({
      ownerSubjectId: OWNER_A,
      runId: RUN_ID,
      mimeType: 'image/png',
      base64: pngBytes(64, 64).toString('base64'),
      attachments
    });
    if (admitted.outcome !== 'admitted') throw new Error(admitted.error.message);
    const asB = await attachments.open({
      attachmentId: admitted.attachmentId,
      asSubjectId: OWNER_B
    });
    expect(asB).toEqual({ refused: 'not-owner' });
    const asA = await attachments.open({
      attachmentId: admitted.attachmentId,
      asSubjectId: OWNER_A
    });
    expect('refused' in asA).toBe(false);
    const unknown = await attachments.open({
      attachmentId: newEntityId(),
      asSubjectId: OWNER_A
    });
    expect(unknown).toEqual({ refused: 'not-found' });
  });

  it('parses exact VP8 lossy WebP dimensions, skips JPEG fill bytes, and refuses zero-dimension headers', async () => {
    // VP8 lossy keyframe: 14-bit width/height are exact (not +1) after 0x9d 0x01 0x2a sync code.
    const vp8 = Buffer.alloc(30);
    vp8.write('RIFF', 0, 'ascii');
    vp8.writeUInt32LE(22, 4);
    vp8.write('WEBP', 8, 'ascii');
    vp8.write('VP8 ', 12, 'ascii');
    vp8.writeUInt32LE(10, 16);
    vp8[23] = 0x9d;
    vp8[24] = 0x01;
    vp8[25] = 0x2a;
    vp8.writeUInt16LE(320, 26);
    vp8.writeUInt16LE(200, 28);
    expect(imageDimensions('image/webp', vp8)).toEqual({ width: 320, height: 200 });

    // Valid JPEG with 0xFF fill bytes before SOF0.
    const jpegWithFill = Buffer.from([
      0xff,
      0xd8, // SOI
      0xff,
      0xff,
      0xc0, // fill byte + SOF0
      0x00,
      0x0b, // length = 11
      0x08, // precision
      0x00,
      0xc8, // height = 200
      0x01,
      0x40, // width = 320
      0x01,
      0x01,
      0x11,
      0x00
    ]);
    expect(imageDimensions('image/jpeg', jpegWithFill)).toEqual({ width: 320, height: 200 });

    // Zero-dimension PNG must be refused as unreadable.
    const attachments = memoryAttachments();
    const zeroPng = await admitMedia({
      ownerSubjectId: OWNER_A,
      runId: RUN_ID,
      mimeType: 'image/png',
      base64: pngBytes(0, 200).toString('base64'),
      attachments
    });
    expect(zeroPng.outcome).toBe('refused');
    expect(attachments.writes).toBe(0);
  });
});
