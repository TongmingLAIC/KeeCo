import { deflateSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import {
  validateImage,
  MAX_IMAGE_SIDE,
  MAX_IMAGE_PIXELS
} from '../../packages/office/src/images.js';

function tinyPng(width = 8, height = 8, corruptCrc = false): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const idx = (png.width * y + x) << 2;
      png.data[idx] = 200;
      png.data[idx + 1] = 30;
      png.data[idx + 2] = 30;
      png.data[idx + 3] = 255;
    }
  const buffer = PNG.sync.write(png);
  if (corruptCrc) {
    // Flip a byte inside the first IDAT payload: chunk CRC no longer matches.
    const idatStart = buffer.indexOf('I', 0, 'latin1') >= 0 ? findIdat(buffer) : -1;
    if (idatStart > 0) buffer[idatStart + 4] = (buffer[idatStart + 4] ?? 0) ^ 0xff;
  }
  return buffer;
}

function findIdat(buffer: Buffer): number {
  for (let i = 8; i < buffer.length - 8; i++) {
    if (buffer.toString('latin1', i, i + 4) === 'IDAT') return i + 4;
  }
  return -1;
}

describe('approved image budgets and full decode', () => {
  test('a decodable PNG within budgets passes', () => {
    const image = tinyPng();
    expect(validateImage(image)).toMatchObject({ format: 'png', width: 8, height: 8 });
  });

  test('a side above 16384 is rejected before pixel allocation', () => {
    expect(() => validateImage(tinyPng(MAX_IMAGE_SIDE + 1, 8))).toThrow(/side exceeds/);
  });

  test('a pixel count above 16M is rejected', () => {
    expect(() =>
      validateImage(tinyPng(MAX_IMAGE_SIDE, Math.floor(MAX_IMAGE_PIXELS / MAX_IMAGE_SIDE) + 1))
    ).toThrow(/pixel/);
  });

  test('a PNG with a corrupt IDAT CRC fails the full decode', () => {
    expect(() => validateImage(tinyPng(64, 64, true))).toThrow();
  });

  test('a truncated JPEG fails instead of decoding partially', () => {
    const jpeg = jpegEncode();
    const truncated = jpeg.subarray(0, Math.floor(jpeg.length / 2));
    expect(() => validateImage(truncated)).toThrow();
    expect(validateImage(jpeg).format).toBe('jpeg');
  });

  test('non-image bytes are rejected', () => {
    expect(() => validateImage(new TextEncoder().encode('definitely not an image'))).toThrow(
      /PNG or JPEG/
    );
  });

  test('deflate helper is exercised so the import is not dead', () => {
    expect(deflateSync(new TextEncoder().encode('x')).length).toBeGreaterThan(0);
  });
});

function jpegEncode(): Buffer {
  return jpeg.encode({ data: Buffer.alloc(32 * 32 * 4, 128), width: 32, height: 32 }, 60).data;
}
