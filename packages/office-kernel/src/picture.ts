import { OfficeError } from './protocol.js';

export function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  // 8-byte signature + IHDR chunk (length, type, width u32, height u32).
  if (bytes.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let index = 0; index < 8; index += 1) {
    if (bytes[index] !== signature[index]) return null;
  }
  const type = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (type !== 'IHDR') return null;
  const width = (bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!;
  const height = (bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!;
  return { width: width >>> 0, height: height >>> 0 };
}

export function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let cursor = 2;
  while (cursor + 4 <= bytes.length) {
    if (bytes[cursor] !== 0xff) {
      cursor += 1;
      continue;
    }
    const marker = bytes[cursor + 1]!;
    // SOF0–SOF15 except DHT / DAC (CC) / JPG carry dimensions.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (cursor + 9 > bytes.length) return null;
      const height = (bytes[cursor + 5]! << 8) | bytes[cursor + 6]!;
      const width = (bytes[cursor + 7]! << 8) | bytes[cursor + 8]!;
      return { width, height };
    }
    const length = (bytes[cursor + 2]! << 8) | bytes[cursor + 3]!;
    if (length < 2) return null;
    cursor += 2 + length;
  }
  return null;
}

export interface PicturePlacement {
  fit: 'cover' | 'contain';
  /** Focal point in the original image, as percentages. */
  focusX?: number;
  focusY?: number;
  behindText?: boolean;
}

export function isPicturePlacement(value: unknown): value is PicturePlacement {
  if (!value || typeof value !== 'object') return false;
  const picture = value as PicturePlacement;
  return (
    ['cover', 'contain'].includes(picture.fit) &&
    (picture.behindText === undefined || typeof picture.behindText === 'boolean') &&
    [picture.focusX, picture.focusY].every(
      (v) =>
        v === undefined ||
        (picture.fit === 'cover' &&
          typeof v === 'number' &&
          Number.isFinite(v) &&
          v >= 0 &&
          v <= 100)
    ) &&
    Object.keys(picture).every((k) => ['fit', 'focusX', 'focusY', 'behindText'].includes(k))
  );
}

export function placePicture(
  bytes: Uint8Array,
  frame: { x: number; y: number; cx: number; cy: number },
  placement: PicturePlacement
) {
  const size = pngDimensions(bytes) ?? jpegDimensions(bytes);
  if (!size?.width || !size.height)
    throw new OfficeError('unsupportedFeature', 'Image dimensions are unavailable.');
  const ratio = size.width / size.height;
  if (placement.fit === 'contain') {
    const cx = Math.max(1, Math.round(Math.min(frame.cx, frame.cy * ratio)));
    const cy = Math.max(1, Math.round(Math.min(frame.cy, frame.cx / ratio)));
    return {
      x: frame.x + Math.round((frame.cx - cx) / 2),
      y: frame.y + Math.round((frame.cy - cy) / 2),
      cx,
      cy,
      crop: undefined
    };
  }
  const visibleWidth = Math.min(1, frame.cx / frame.cy / ratio);
  const visibleHeight = Math.min(1, (frame.cy / frame.cx) * ratio);
  const cropAxis = (visible: number, focus = 50) => {
    const total = Math.min(99999, Math.round((1 - visible) * 100000));
    const lead = Math.max(0, Math.min(total, Math.round((focus / 100 - visible / 2) * 100000)));
    return [lead, total - lead] as const;
  };
  const [left, right] = cropAxis(visibleWidth, placement.focusX);
  const [top, bottom] = cropAxis(visibleHeight, placement.focusY);
  return { ...frame, crop: 'l=' + left + ',t=' + top + ',r=' + right + ',b=' + bottom };
}
