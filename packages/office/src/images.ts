import { pngDimensions, jpegDimensions } from '@keeco/office-kernel';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';

/**
 * Approved image validation. Production budgets: PNG/JPEG only,
 * side length <= 16384, pixels <= 16,000,000, and a FULL decode (PNG includes
 * IDAT CRC checking via pngjs; jpeg-js runs with tolerant:false) so a lying
 * header cannot smuggle undecodable bytes. Dimension pre-checks run before
 * any pixel allocation.
 */

export const MAX_IMAGE_SIDE = 16384;
export const MAX_IMAGE_PIXELS = 16_000_000;

export class ImageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageValidationError';
  }
}

function precheckDimensions(width: number, height: number): void {
  if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE)
    throw new ImageValidationError(`图像边长超过 ${MAX_IMAGE_SIDE}px 上限（${width}x${height}）`);
  if (width * height > MAX_IMAGE_PIXELS)
    throw new ImageValidationError(`图像超过 ${MAX_IMAGE_PIXELS} 像素上限（${width}x${height}）`);
}

export function isPng(bytes: Uint8Array): boolean {
  return pngDimensions(bytes) !== null;
}

export function isJpeg(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && jpegDimensions(bytes) !== null
  );
}

/**
 * Full decode of an approved image. Throws ImageValidationError for anything
 * that is not a decodable PNG/JPEG within the platform budgets.
 */
export function validateImage(bytes: Uint8Array): {
  format: 'png' | 'jpeg';
  width: number;
  height: number;
} {
  const pngHeader = pngDimensions(bytes);
  const jpegHeader = pngHeader === null ? jpegDimensions(bytes) : null;
  if (pngHeader) {
    precheckDimensions(pngHeader.width, pngHeader.height);
    // pngjs verifies every chunk CRC while decoding (checkCRC defaults on).
    let decoded: ReturnType<typeof PNG.sync.read>;
    try {
      decoded = PNG.sync.read(Buffer.from(bytes), { checkCRC: true });
    } catch {
      throw new ImageValidationError('PNG 解码失败');
    }
    if (!decoded.width || !decoded.height || decoded.data.length === 0)
      throw new ImageValidationError('PNG 解码失败');
    precheckDimensions(decoded.width, decoded.height);
    return { format: 'png', width: decoded.width, height: decoded.height };
  }
  if (jpegHeader) {
    precheckDimensions(jpegHeader.width, jpegHeader.height);
    let decoded: { width: number; height: number; data: Uint8Array };
    try {
      decoded = jpeg.decode(Buffer.from(bytes), {
        useTArray: true,
        tolerantDecoding: false,
        maxMemoryUsageInMB: 512
      });
    } catch {
      throw new ImageValidationError('JPEG 解码失败');
    }
    if (!decoded.width || !decoded.height || decoded.data.length === 0)
      throw new ImageValidationError('JPEG 解码失败');
    precheckDimensions(decoded.width, decoded.height);
    return { format: 'jpeg', width: decoded.width, height: decoded.height };
  }
  throw new ImageValidationError('图像不是可解码的 PNG 或 JPEG');
}
