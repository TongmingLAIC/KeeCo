import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { validCodeArchive, validSvgPreview } from '../apps/api/src/document-archive.js';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipFixtureEntry {
  readonly name: string;
  readonly localName?: string;
  readonly method?: number;
  readonly localMethod?: number;
  readonly localFlags?: number;
  readonly raw?: Buffer;
  readonly compressed?: Buffer;
  readonly spoofedUncompressedSize?: number;
  readonly crc?: number;
}

function buildZip(entries: readonly ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const centralName = Buffer.from(entry.name, 'utf8');
    const localName = Buffer.from(entry.localName ?? entry.name, 'utf8');
    const method = entry.method ?? 8;
    const localMethod = entry.localMethod ?? method;
    const raw = entry.raw ?? Buffer.alloc(0);
    const compressed = entry.compressed ?? (method === 8 ? deflateRawSync(raw) : raw);
    const uncompressedSize = entry.spoofedUncompressedSize ?? raw.length;
    const crc = entry.crc ?? crc32(raw);

    const local = Buffer.alloc(30 + localName.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.localFlags ?? 0, 6);
    local.writeUInt16LE(localMethod, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(localName.length, 26);
    local.writeUInt16LE(0, 28);
    localName.copy(local, 30);

    const central = Buffer.alloc(46 + centralName.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(centralName.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralName.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

describe('document-archive validators', () => {
  it('accepts valid archives with deflated, stored, and empty deflated entries', () => {
    const archive = buildZip([
      { name: 'src/index.ts', method: 8, raw: Buffer.from('export const ok = true;\n') },
      { name: 'README.md', method: 0, raw: Buffer.from('# Code archive\n') },
      { name: '.gitkeep', method: 8, raw: Buffer.alloc(0) }
    ]);
    expect(validCodeArchive(archive)).toBe(true);
  });

  it('bounds synchronous decompression when a deflated entry exceeds its declared uncompressedSize', () => {
    // 16 MiB of zeros compresses to ~16 KiB; without maxOutputLength, inflateRawSync
    // allocates ~32 MiB synchronously before the post-inflation length check runs.
    const oversizedPayload = deflateRawSync(Buffer.alloc(16 * 1024 * 1024, 0));
    const spoofedNonEmpty = buildZip([
      {
        name: 'src/index.ts',
        method: 8,
        compressed: oversizedPayload,
        spoofedUncompressedSize: 16,
        crc: 0
      }
    ]);
    const spoofedZero = buildZip([
      {
        name: 'src/empty.ts',
        method: 8,
        compressed: oversizedPayload,
        spoofedUncompressedSize: 0,
        crc: 0
      }
    ]);

    const abBefore = process.memoryUsage().arrayBuffers;
    expect(validCodeArchive(spoofedNonEmpty)).toBe(false);
    expect(validCodeArchive(spoofedZero)).toBe(false);
    const abDeltaBytes = process.memoryUsage().arrayBuffers - abBefore;

    // Bounded inflation aborts at maxOutputLength (16 bytes / 1 byte) in <1ms with negligible allocation.
    expect(abDeltaBytes).toBeLessThan(4 * 1024 * 1024);
  });

  it('rejects archives whose local header filename differs from the central directory', () => {
    const archive = buildZip([
      {
        name: 'src/index.ts',
        localName: '../../evil.t',
        method: 8,
        raw: Buffer.from('export const ok = true;\n')
      }
    ]);
    expect(validCodeArchive(archive)).toBe(false);
  });

  it('rejects archives whose local header compression method or encryption flags diverge from central directory', () => {
    const mismatchedMethod = buildZip([
      {
        name: 'src/index.ts',
        method: 8,
        localMethod: 0,
        raw: Buffer.from('export const ok = true;\n')
      }
    ]);
    const encryptedLocal = buildZip([
      {
        name: 'src/index.ts',
        method: 8,
        localFlags: 1,
        raw: Buffer.from('export const ok = true;\n')
      }
    ]);
    expect(validCodeArchive(mismatchedMethod)).toBe(false);
    expect(validCodeArchive(encryptedLocal)).toBe(false);
  });

  it('validates SVG previews with valid entities and rejects DOCTYPE or unknown entities', () => {
    expect(
      validSvgPreview(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>A &amp; B &#60;</text></svg>')
      )
    ).toBe(true);
    expect(
      validSvgPreview(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>&bogus;</text></svg>')
      )
    ).toBe(false);
    expect(
      validSvgPreview(Buffer.from('<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>'))
    ).toBe(false);
  });
});
