import { deflateRawSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { concatBytes, crc32, utf8Encode, writeU16, writeU32 } from '../packages/zip/src/bytes.js';
import { nodeZipHost, parseZip, readPartBytes, zipFromParts } from '../packages/zip/src/node.js';

interface RawZipEntryOptions {
  name: string;
  compressed: Uint8Array;
  method: number;
  flags?: number;
  crc: number;
  compressedSize?: number;
  uncompressedSize: number;
  dataDescriptor?: {
    withSignature: boolean;
    crc: number;
    compressedSize: number;
    uncompressedSize: number;
  };
}

function buildRawZip(
  entries: RawZipEntryOptions[],
  overrides?: {
    diskEntryCount?: number;
    totalEntryCount?: number;
    cdSize?: number;
    cdOffset?: number;
  }
): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = utf8Encode(entry.name);
    const flags = entry.flags ?? (entry.dataDescriptor ? 0x0008 : 0);
    const compressedSize = entry.compressedSize ?? entry.compressed.length;
    const localHeader = new Uint8Array(30 + nameBytes.length);
    writeU32(localHeader, 0, 0x04034b50);
    writeU16(localHeader, 4, 20);
    writeU16(localHeader, 6, flags);
    writeU16(localHeader, 8, entry.method);
    writeU32(localHeader, 14, entry.dataDescriptor ? 0 : entry.crc);
    writeU32(localHeader, 18, entry.dataDescriptor ? 0 : compressedSize);
    writeU32(localHeader, 22, entry.dataDescriptor ? 0 : entry.uncompressedSize);
    writeU16(localHeader, 26, nameBytes.length);
    localHeader.set(nameBytes, 30);

    let descriptor = new Uint8Array();
    if (entry.dataDescriptor) {
      const dd = entry.dataDescriptor;
      descriptor = new Uint8Array(dd.withSignature ? 16 : 12);
      let at = 0;
      if (dd.withSignature) {
        writeU32(descriptor, 0, 0x08074b50);
        at = 4;
      }
      writeU32(descriptor, at, dd.crc);
      writeU32(descriptor, at + 4, dd.compressedSize);
      writeU32(descriptor, at + 8, dd.uncompressedSize);
    }

    const localRecord = concatBytes([localHeader, entry.compressed, descriptor]);
    const central = new Uint8Array(46 + nameBytes.length);
    writeU32(central, 0, 0x02014b50);
    writeU16(central, 4, 20);
    writeU16(central, 6, 20);
    writeU16(central, 8, flags);
    writeU16(central, 10, entry.method);
    writeU32(central, 16, entry.crc);
    writeU32(central, 20, compressedSize);
    writeU32(central, 24, entry.uncompressedSize);
    writeU16(central, 28, nameBytes.length);
    writeU32(central, 42, offset);
    central.set(nameBytes, 46);

    locals.push(localRecord);
    centrals.push(central);
    offset += localRecord.length;
  }

  const centralDir = concatBytes(centrals);
  const eocd = new Uint8Array(22);
  writeU32(eocd, 0, 0x06054b50);
  writeU16(eocd, 8, overrides?.diskEntryCount ?? entries.length);
  writeU16(eocd, 10, overrides?.totalEntryCount ?? entries.length);
  writeU32(eocd, 12, overrides?.cdSize ?? centralDir.length);
  writeU32(eocd, 16, overrides?.cdOffset ?? offset);

  return concatBytes([...locals, centralDir, eocd]);
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('@keeco/zip inflate budget and structural guards', () => {
  test('nodeZipHost.inflate honors expectedBytes and rejects streams exceeding the declared budget', () => {
    const bomb = deflateRawSync(new Uint8Array(2 * 1024 * 1024));
    const error = captureError(() => nodeZipHost.inflate(bomb, 8, 16)) as
      (Error & { code?: string }) | undefined;
    expect(error).toBeInstanceOf(Error);
    expect(error?.code).toBe('ERR_BUFFER_TOO_LARGE');
  });

  test('nodeZipHost.inflate handles expectedBytes === 0 for empty deflate streams', () => {
    const emptyDeflate = deflateRawSync(new Uint8Array(0));
    expect(nodeZipHost.inflate(emptyDeflate, 8, 0)).toEqual(new Uint8Array(0));
  });

  test('readPartBytes maps inflate buffer-limit overflow to typed packageInvalid error', () => {
    const actual = new Uint8Array(2 * 1024 * 1024);
    const compressed = deflateRawSync(actual);
    const archive = buildRawZip([
      {
        name: 'doc.xml',
        compressed,
        method: 8,
        crc: crc32(actual),
        uncompressedSize: 16
      }
    ]);
    const parsed = parseZip(archive);
    const error = captureError(() => readPartBytes(parsed.entries[0]!, nodeZipHost)) as
      (Error & { code?: string }) | undefined;
    expect(error).toBeInstanceOf(Error);
    expect(error?.code).toBe('packageInvalid');
    expect(error?.message).toContain('unexpected size');
  });

  test('parseZip rejects EOCD disk entry count mismatch, out-of-bounds central directory, and truncated entries', () => {
    const payload = utf8Encode('hello');
    const mismatchedCount = buildRawZip(
      [
        {
          name: 'a.txt',
          compressed: payload,
          method: 0,
          crc: crc32(payload),
          uncompressedSize: payload.length
        }
      ],
      { diskEntryCount: 0, totalEntryCount: 1 }
    );
    const countErr = captureError(() => parseZip(mismatchedCount)) as
      (Error & { code?: string }) | undefined;
    expect(countErr?.code).toBe('packageInvalid');

    const badCdSize = buildRawZip(
      [
        {
          name: 'a.txt',
          compressed: payload,
          method: 0,
          crc: crc32(payload),
          uncompressedSize: payload.length
        }
      ],
      { cdSize: 9999 }
    );
    const boundsErr = captureError(() => parseZip(badCdSize)) as
      (Error & { code?: string }) | undefined;
    expect(boundsErr?.code).toBe('packageInvalid');

    const shortCdSize = buildRawZip(
      [
        {
          name: 'a.txt',
          compressed: payload,
          method: 0,
          crc: crc32(payload),
          uncompressedSize: payload.length
        }
      ],
      { cdSize: 47 }
    );
    const truncatedErr = captureError(() => parseZip(shortCdSize)) as
      (Error & { code?: string }) | undefined;
    expect(truncatedErr?.code).toBe('packageInvalid');
  });

  test('parseZip rejects zero compressed size with non-zero uncompressed size and mismatched STORE sizes', () => {
    const zeroCompressed = buildRawZip([
      {
        name: 'ghost.xml',
        compressed: new Uint8Array(0),
        method: 8,
        crc: 0,
        compressedSize: 0,
        uncompressedSize: 1024
      }
    ]);
    const zeroErr = captureError(() => parseZip(zeroCompressed)) as
      (Error & { code?: string }) | undefined;
    expect(zeroErr?.code).toBe('packageRejected');

    const payload = utf8Encode('abc');
    const badStore = buildRawZip([
      {
        name: 'store.txt',
        compressed: payload,
        method: 0,
        crc: crc32(payload),
        compressedSize: payload.length,
        uncompressedSize: payload.length + 10
      }
    ]);
    const storeErr = captureError(() => parseZip(badStore)) as
      (Error & { code?: string }) | undefined;
    expect(storeErr?.code).toBe('packageInvalid');
  });

  test('parseZip verifies bit-3 data descriptor values against the central directory', () => {
    const payload = utf8Encode('<root>ok</root>');
    const compressed = deflateRawSync(payload);
    const checksum = crc32(payload);

    const forgedDescriptor = buildRawZip([
      {
        name: 'content.xml',
        compressed,
        method: 8,
        flags: 0x0008,
        crc: checksum,
        uncompressedSize: payload.length,
        dataDescriptor: {
          withSignature: true,
          crc: checksum ^ 0xff,
          compressedSize: compressed.length,
          uncompressedSize: payload.length
        }
      }
    ]);
    const descErr = captureError(() => parseZip(forgedDescriptor)) as
      (Error & { code?: string }) | undefined;
    expect(descErr?.code).toBe('packageRejected');

    for (const withSignature of [true, false]) {
      const valid = buildRawZip([
        {
          name: 'content.xml',
          compressed,
          method: 8,
          flags: 0x0008,
          crc: checksum,
          uncompressedSize: payload.length,
          dataDescriptor: {
            withSignature,
            crc: checksum,
            compressedSize: compressed.length,
            uncompressedSize: payload.length
          }
        }
      ]);
      const parsed = parseZip(valid);
      expect(readPartBytes(parsed.entries[0]!, nodeZipHost)).toEqual(payload);
    }
  });

  test('valid STORE and DEFLATE archives continue to parse and round-trip cleanly', () => {
    const text = utf8Encode('KeeCo zip codec round-trip');
    const storedZip = zipFromParts({ 'notes/hello.txt': text });
    const parsedStored = parseZip(storedZip);
    expect(readPartBytes(parsedStored.entries[0]!, nodeZipHost)).toEqual(text);

    const compressed = deflateRawSync(text);
    const deflatedZip = buildRawZip([
      {
        name: 'notes/deflated.txt',
        compressed,
        method: 8,
        crc: crc32(text),
        uncompressedSize: text.length
      }
    ]);
    const parsedDeflated = parseZip(deflatedZip);
    expect(readPartBytes(parsedDeflated.entries[0]!, nodeZipHost)).toEqual(text);
  });
});
