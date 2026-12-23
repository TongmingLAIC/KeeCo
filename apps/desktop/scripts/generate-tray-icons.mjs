// Generates the desktop icon assets from the single brand source
// (public/keeco.png; public/logo-mark.png is byte-identical and kept as an
// alias — scripts/ci/icon-assets.test.mjs asserts both stay in sync):
//   resources/icons/keeco-tray.ico  multi-size ICO for the Windows tray
//   resources/icons/keeco-tray.png  32x32 PNG for Linux and fallback
//   resources/icons/keeco-trayTemplate{,@2x}.png  macOS menu bar
//   resources/icons/keeco.png       byte-identical copy for the
//                                   BrowserWindow/taskbar window icon
// Re-run from the repo root after the brand mark changes:
//   node apps/desktop/scripts/generate-tray-icons.mjs
// Box-filter downscaling (fractional coverage) keeps the mark legible at
// 16px, where nearest-neighbour drops strokes.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { PNG } from 'pngjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '../../../public/keeco.png');
const outDir = path.resolve(here, '../resources/icons');

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const PNG_SIZE = 32;

function decode(path) {
  return PNG.sync.read(readFileSync(path));
}

// Area-average resample: every destination pixel averages the source pixels
// it covers (fractional edge coverage included). Alpha is treated the same
// way so edges stay clean.
function resample(src, dstSize) {
  const dst = new PNG({ width: dstSize, height: dstSize });
  const scaleX = src.width / dstSize;
  const scaleY = src.height / dstSize;
  for (let y = 0; y < dstSize; y++) {
    const y0 = y * scaleY;
    const y1 = Math.min((y + 1) * scaleY, src.height);
    for (let x = 0; x < dstSize; x++) {
      const x0 = x * scaleX;
      const x1 = Math.min((x + 1) * scaleX, src.width);
      let r = 0,
        g = 0,
        b = 0,
        a = 0,
        area = 0;
      for (let sy = Math.floor(y0); sy < Math.ceil(y1) && sy < src.height; sy++) {
        const fy = Math.min(sy + 1, y1) - Math.max(sy, y0);
        if (fy <= 0) continue;
        for (let sx = Math.floor(x0); sx < Math.ceil(x1) && sx < src.width; sx++) {
          const fx = Math.min(sx + 1, x1) - Math.max(sx, x0);
          if (fx <= 0) continue;
          const w = fx * fy;
          const i = (sy * src.width + sx) * 4;
          r += src.data[i] * w;
          g += src.data[i + 1] * w;
          b += src.data[i + 2] * w;
          a += src.data[i + 3] * w;
          area += w;
        }
      }
      const o = (y * dstSize + x) * 4;
      dst.data[o] = Math.round(r / area);
      dst.data[o + 1] = Math.round(g / area);
      dst.data[o + 2] = Math.round(b / area);
      dst.data[o + 3] = Math.round(a / area);
    }
  }
  return dst;
}

function pngToBuffer(png) {
  return PNG.sync.write(png, { colorType: 6 });
}

function menuBarIcon(src, scale) {
  // At 26pt the white mark spans the central 18pt. Its brightness becomes the template mask.
  const tile = resample(src, 26 * scale);
  const size = 18 * scale;
  const icon = new PNG({ width: size, height: size });
  PNG.bitblt(tile, icon, 4 * scale, 4 * scale, size, size, 0, 0);
  for (let i = 0; i < icon.data.length; i += 4) {
    icon.data[i + 3] = icon.data[i];
    icon.data.fill(0, i, i + 3);
  }
  return pngToBuffer(icon);
}

// ICO container with PNG-compressed entries (supported since Windows Vista).
function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  const directory = Buffer.alloc(16 * entries.length);
  let offset = header.length + directory.length;
  const bodies = [];
  entries.forEach((entry, index) => {
    const base = index * 16;
    directory.writeUInt8(entry.size === 256 ? 0 : entry.size, base);
    directory.writeUInt8(entry.size === 256 ? 0 : entry.size, base + 1);
    directory.writeUInt8(0, base + 2); // palette
    directory.writeUInt8(0, base + 3); // reserved
    directory.writeUInt16LE(1, base + 4); // planes
    directory.writeUInt16LE(32, base + 6); // bits per pixel
    directory.writeUInt32LE(entry.body.length, base + 8);
    directory.writeUInt32LE(offset, base + 12);
    offset += entry.body.length;
    bodies.push(entry.body);
  });
  return Buffer.concat([header, directory, ...bodies]);
}

const src = decode(source);
mkdirSync(outDir, { recursive: true });

const entries = ICO_SIZES.map((size) => ({
  size,
  body: pngToBuffer(resample(src, size))
}));
writeFileSync(path.join(outDir, 'keeco-tray.ico'), buildIco(entries));
writeFileSync(path.join(outDir, 'keeco-tray.png'), pngToBuffer(resample(src, PNG_SIZE)));
writeFileSync(path.join(outDir, 'keeco-trayTemplate.png'), menuBarIcon(src, 1));
writeFileSync(path.join(outDir, 'keeco-trayTemplate@2x.png'), menuBarIcon(src, 2));
// Window/taskbar icon: the brand mark verbatim (Electron scales it per DPI).
writeFileSync(path.join(outDir, 'keeco.png'), readFileSync(source));

for (const entry of entries) {
  console.log(`keeco-tray.ico ${entry.size}x${entry.size} ${entry.body.length}B`);
}
console.log(`keeco-tray.png ${PNG_SIZE}x${PNG_SIZE}`);
console.log(`keeco.png ${src.width}x${src.height} (verbatim copy)`);
