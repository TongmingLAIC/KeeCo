import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { ImageValidationError, validateImage } from '../packages/office/src/index.js';
import { runOfficeCompute } from '../packages/office/src/compute.js';

function makeValidPng(): Uint8Array {
  const png = new PNG({ width: 1, height: 1 });
  png.data[0] = 255;
  png.data[1] = 0;
  png.data[2] = 0;
  png.data[3] = 255;
  return new Uint8Array(PNG.sync.write(png));
}

function makeValidJpeg(): Uint8Array {
  return new Uint8Array(
    jpeg.encode({ data: Buffer.from([255, 0, 0, 255]), width: 1, height: 1 }, 90).data
  );
}

describe('office validateImage', () => {
  it('accepts valid PNG and JPEG images', () => {
    expect(validateImage(makeValidPng())).toEqual({ format: 'png', width: 1, height: 1 });
    expect(validateImage(makeValidJpeg())).toEqual({ format: 'jpeg', width: 1, height: 1 });
  });

  it('wraps corrupted PNG decoder failures as localized ImageValidationError', async () => {
    const corruptPng = new Uint8Array(makeValidPng());
    corruptPng[corruptPng.length - 18] ^= 0xff;

    expect(() => validateImage(corruptPng)).toThrow(ImageValidationError);
    expect(() => validateImage(corruptPng)).toThrow('PNG 解码失败');
    await expect(
      runOfficeCompute({ operation: 'validate-image', content: corruptPng })
    ).rejects.toThrow(ImageValidationError);
  });

  it('wraps truncated JPEG decoder failures as localized ImageValidationError', async () => {
    const validJpeg = makeValidJpeg();
    const truncatedJpeg = validJpeg.subarray(0, validJpeg.length - 12);

    expect(() => validateImage(truncatedJpeg)).toThrow(ImageValidationError);
    expect(() => validateImage(truncatedJpeg)).toThrow('JPEG 解码失败');
    await expect(
      runOfficeCompute({ operation: 'validate-image', content: truncatedJpeg })
    ).rejects.toThrow(ImageValidationError);
  });

  it('rejects non-PNG/JPEG bytes with ImageValidationError', () => {
    expect(() => validateImage(new Uint8Array([1, 2, 3, 4]))).toThrow(ImageValidationError);
    expect(() => validateImage(new Uint8Array([1, 2, 3, 4]))).toThrow(
      '图像不是可解码的 PNG 或 JPEG'
    );
  });
});
