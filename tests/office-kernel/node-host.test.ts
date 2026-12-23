import { randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { crc32, utf8Encode, writeU16, writeU32 } from '../../packages/office-kernel/src/bytes.js';
import { MAX_PART_BYTES } from '../../packages/office-kernel/src/host.js';
import { createNodeHost } from '../../packages/office-kernel/src/node-host.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import { parseZip, zipFromParts } from '../../packages/office-kernel/src/zip.js';
import { capture } from './host.js';
import { testHost } from './host.js';

interface CraftedEntry {
  name: string;
  payload: Uint8Array;
  declaredUncompressed: number;
}

/** Multi-entry DEFLATE zip whose declared uncompressed sizes are attacker-controlled. */
function craftedZip(entries: CraftedEntry[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  const names: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const compressed = deflateRawSync(entry.payload);
    const name = utf8Encode(entry.name);
    const local = new Uint8Array(30 + name.length + compressed.length);
    writeU32(local, 0, 0x04034b50);
    writeU16(local, 4, 20); // version needed
    writeU16(local, 6, 0); // flags
    writeU16(local, 8, 8); // method deflate
    writeU32(local, 14, crc32(entry.payload));
    writeU32(local, 18, compressed.length);
    writeU32(local, 22, entry.declaredUncompressed);
    writeU16(local, 26, name.length);
    local.set(name, 30);
    local.set(compressed, 30 + name.length);
    const central = new Uint8Array(46 + name.length);
    writeU32(central, 0, 0x02014b50);
    writeU16(central, 4, 20); // version made by
    writeU16(central, 6, 20); // version needed
    writeU16(central, 8, 0); // flags
    writeU16(central, 10, 8); // method deflate
    writeU32(central, 16, crc32(entry.payload));
    writeU32(central, 20, compressed.length);
    writeU32(central, 24, entry.declaredUncompressed);
    writeU16(central, 28, name.length);
    writeU32(central, 42, offset);
    central.set(name, 46);
    locals.push(local);
    centrals.push(central);
    names.push(name);
    offset += local.length;
  }
  const centralDirectory = centrals.reduce((total, chunk) => total + chunk.length, 0);
  const eocd = new Uint8Array(22);
  writeU32(eocd, 0, 0x06054b50);
  writeU16(eocd, 8, entries.length); // entries on disk
  writeU16(eocd, 10, entries.length); // total entries
  writeU32(eocd, 12, centralDirectory);
  writeU32(eocd, 16, offset);
  const out = new Uint8Array(offset + centralDirectory + 22);
  let at = 0;
  for (const chunk of [...locals, ...centrals, eocd]) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

describe('Node host inflate is bounded during decompression', () => {
  test('a deflate stream larger than MAX_PART_BYTES throws instead of materializing', () => {
    const bomb = deflateRawSync(new Uint8Array(MAX_PART_BYTES + 1024 * 1024));
    const error = capture(() => testHost.inflate(bomb, 8));
    expect(error).toBeInstanceOf(Error);
  });

  test('an honest small part still inflates and round-trips', () => {
    const payload = utf8Encode('<a>hello</a>');
    expect(testHost.inflate(deflateRawSync(payload), 8)).toEqual(payload);
  });

  test('unsupported compression methods are refused', () => {
    expect(() => testHost.inflate(utf8Encode('x'), 12)).toThrow(
      /Unsupported zip compression method/
    );
  });
});

describe('a lying ZIP header cannot bypass the computation-layer budgets', () => {
  test('openDocument rejects a declared-small part that actually inflates beyond 64 MiB', () => {
    // The header claims ~64 KiB so every parse-time size and ratio check
    // passes; only the bounded inflate stops the ~65 MiB expansion.
    const bomb = craftedZip([
      {
        name: 'ppt/slides/slide1.xml',
        payload: new Uint8Array(MAX_PART_BYTES + 1024 * 1024),
        declaredUncompressed: 64 * 1024
      }
    ]);
    const error = capture(() => openDocument(bomb, testHost));
    expect(error).toBeInstanceOf(Error);
  });

  test('parseZip rejects a declared part above the 64 MiB per-part limit', () => {
    const oversized = craftedZip([
      {
        name: 'ppt/big.bin',
        payload: new Uint8Array(1024),
        declaredUncompressed: MAX_PART_BYTES + 1
      }
    ]);
    expect(() => parseZip(oversized)).toThrow(/exceeds the size limit/);
  });

  test('parseZip rejects a declared compression ratio above 100', () => {
    const payload = new Uint8Array(200 * 1024).fill(0);
    const lying = craftedZip([
      { name: 'ppt/ratio.bin', payload, declaredUncompressed: deflateRawSync(payload).length * 101 }
    ]);
    expect(() => parseZip(lying)).toThrow(/compression-ratio/);
  });

  test('parseZip rejects more than 10000 entries', () => {
    const parts: Record<string, Uint8Array> = {};
    for (let index = 0; index < 10001; index += 1) parts[`ppt/e${index}.bin`] = utf8Encode('x');
    expect(() => parseZip(zipFromParts(parts))).toThrow(/too many parts/);
  });

  test('parseZip rejects a declared total uncompressed size above 256 MiB', () => {
    // Five incompressible ~700 KiB payloads each declared as 60 MiB keep the
    // per-part (64 MiB) and ratio (<100) checks green while the cumulative
    // total reaches 300 MiB and trips the package-level budget.
    const entries: CraftedEntry[] = Array.from({ length: 5 }, (_, index) => ({
      name: `ppt/total${index}.bin`,
      payload: randomBytes(700 * 1024),
      declaredUncompressed: 60 * 1024 * 1024
    }));
    expect(() => parseZip(craftedZip(entries))).toThrow(/uncompressed size exceeds the limit/);
  });
});

describe('insertImage only consumes caller-approved asset bytes', () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEUlEQVR4nGJiYGBgAAQAAP//AA8AA/6P688AAAAASUVORK5CYII=';

  test('an assetId absent from the approved map is rejected with permissionDenied', () => {
    const opened = openDocument(createPresentation('资产'), testHost);
    const error = capture(() =>
      applyCommands(
        opened,
        [
          {
            type: 'insertImage',
            slideId: opened.model.slides[0]!.slideId,
            clientRef: 'img',
            assetId: 'not-approved'
          }
        ],
        testHost
      )
    );
    expect((error as { code?: string }).code).toBe('permissionDenied');
  });

  test('a byte map that never touches files or URLs approves the asset', () => {
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const host = createNodeHost({ approvedAssets: new Map([['logo', bytes]]) });
    const opened = openDocument(createPresentation('资产'), host);
    const result = applyCommands(
      opened,
      [
        {
          type: 'insertImage',
          slideId: opened.model.slides[0]!.slideId,
          clientRef: 'img',
          assetId: 'logo'
        }
      ],
      host
    );
    const view = inspectDocument(openDocument(result.output, host));
    expect(view.slides[0]!.elements.some((element) => element.kind === 'picture')).toBe(true);
  });

  test('approved bytes that are not PNG/JPEG are rejected', () => {
    const host = createNodeHost({
      approvedAssets: new Map([['text', utf8Encode('<svg onload=alert(1)/>')]])
    });
    const opened = openDocument(createPresentation('资产'), host);
    const error = capture(() =>
      applyCommands(
        opened,
        [
          {
            type: 'insertImage',
            slideId: opened.model.slides[0]!.slideId,
            clientRef: 'img',
            assetId: 'text'
          }
        ],
        host
      )
    );
    expect(error).toBeInstanceOf(Error);
  });

  test('an imageBase64 field is rejected even alongside an approved assetId', () => {
    // Production rule (old Go runtime/service.go:1209): image bytes are never
    // accepted in tool JSON — only an owner-authorized assetId resolved
    // through the host's approved map. The unknown field must fail command
    // validation even when the assetId itself would have been approved. The
    // wire-level cast is deliberate: a hostile client sends arbitrary JSON.
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const host = createNodeHost({ approvedAssets: new Map([['logo', bytes]]) });
    const opened = openDocument(createPresentation('资产'), host);
    const smuggled = {
      type: 'insertImage',
      slideId: opened.model.slides[0]!.slideId,
      clientRef: 'img',
      assetId: 'logo',
      imageBase64: png
    } as unknown as Parameters<typeof applyCommands>[1][number];
    const error = capture(() => applyCommands(opened, [smuggled], host));
    expect((error as { code?: string }).code).toBe('operationInvalid');
    expect((error as Error).message).toMatch(/imageBase64/);
    expect((error as Error).message).not.toContain(png);
  });

  test('an imageBase64-only command is rejected without any approved map', () => {
    const opened = openDocument(createPresentation('资产'), testHost);
    const smuggled = {
      type: 'insertImage',
      slideId: opened.model.slides[0]!.slideId,
      clientRef: 'img',
      imageBase64: png
    } as unknown as Parameters<typeof applyCommands>[1][number];
    const error = capture(() => applyCommands(opened, [smuggled], testHost));
    expect((error as { code?: string }).code).toBe('operationInvalid');
  });
});
