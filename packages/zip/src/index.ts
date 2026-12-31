import { concatBytes, crc32, readU16, readU32, utf8Decode, writeU16, writeU32 } from './bytes.js';
export * from './bytes.js';
export interface ZipHost {
  inflate(data: Uint8Array, method: number, expectedBytes?: number): Uint8Array;
}
export const MAX_ZIP_ENTRIES = 10_000;
export const MAX_PART_BYTES = 64 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
export const MAX_COMPRESSION_RATIO = 100;
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const DATA_DESC_SIG = 0x08074b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const ZIP64 = 0xffffffff;

export interface ZipEntry {
  name: string;
  nameBytes: Uint8Array;
  compressionMethod: number;
  flagBits: number;
  lastModTime: number;
  lastModDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  versionNeeded: number;
  versionMadeBy: number;
  internalAttr: number;
  externalAttr: number;
  extra: Uint8Array;
  comment: Uint8Array;
  compressedData: Uint8Array;
  localRecord: Uint8Array;
}

export interface ParsedZip {
  entries: ZipEntry[];
  comment: Uint8Array;
}

export function createZipCodec(
  PackageError: new (
    code: 'packageInvalid' | 'packageRejected',
    message: string,
    details?: Record<string, unknown>
  ) => Error
) {
  function findEocd(data: Uint8Array): number {
    const minOffset = Math.max(0, data.length - 22 - 65535);
    for (let offset = data.length - 22; offset >= minOffset; offset -= 1) {
      if (readU32(data, offset) !== EOCD_SIG) {
        continue;
      }
      const commentLength = readU16(data, offset + 20);
      if (offset + 22 + commentLength === data.length) {
        return offset;
      }
    }
    throw new PackageError('packageInvalid', '未找到 ZIP 中央目录结束记录。');
  }

  function decodeName(bytes: Uint8Array, utf8: boolean): string {
    if (utf8) {
      return utf8Decode(bytes);
    }
    return Array.from(bytes, (value) => String.fromCharCode(value)).join('');
  }

  function normalizeZipName(name: string): string {
    return name.replaceAll('\\', '/').replace(/^\/+/, '');
  }

  function assertSafeZipName(name: string): string {
    // Validate the RAW name before any normalization: normalization would
    // quietly launder absolute and backslash-rooted names into relative ones,
    // and since preserved entries keep their raw local/central records, a
    // package whose headers agree on an unsafe raw name must be rejected here —
    // not sanitized into something that looks safe.
    if (name.startsWith('/') || name.startsWith('\\')) {
      throw new PackageError('packageRejected', 'ZIP 条目名称是绝对路径或 UNC 风格。', {
        name
      });
    }
    if (/^[A-Za-z]:/.test(name)) {
      throw new PackageError('packageRejected', 'ZIP 条目名称带有盘符。', { name });
    }
    // Detection of control characters in attacker-controlled raw names is the
    // purpose of this regex; the lint rule is suppressed locally.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f]/.test(name)) {
      throw new PackageError('packageRejected', 'ZIP 条目名称包含控制字符。', {
        name
      });
    }
    if (name.split(/[\\/]/).includes('..')) {
      throw new PackageError('packageRejected', 'ZIP 条目路径越出包根目录。', {
        name
      });
    }
    const normalized = normalizeZipName(name);
    if (!normalized || normalized.endsWith('/')) {
      throw new PackageError('packageRejected', 'ZIP 目录条目不是 OPC 部件。', {
        name
      });
    }
    if (normalized.includes('..') || normalized.includes(':') || normalized.includes('\\')) {
      throw new PackageError('packageRejected', 'ZIP 条目路径不安全。', { name });
    }
    return normalized;
  }

  function dataDescriptorMatches(
    data: Uint8Array,
    offset: number,
    entry: { crc32: number; compressedSize: number; uncompressedSize: number }
  ): boolean {
    return (
      readU32(data, offset) === entry.crc32 &&
      readU32(data, offset + 4) === entry.compressedSize &&
      readU32(data, offset + 8) === entry.uncompressedSize
    );
  }

  function readLocalRecord(
    data: Uint8Array,
    offset: number,
    cdOffset: number,
    cdEnd: number,
    entry: {
      name: string;
      nameBytes: Uint8Array;
      crc32: number;
      compressedSize: number;
      uncompressedSize: number;
      compressionMethod: number;
      flagBits: number;
    }
  ): {
    localRecord: Uint8Array;
    compressedData: Uint8Array;
  } {
    if (offset + 30 > data.length || readU32(data, offset) !== LOCAL_SIG) {
      throw new PackageError('packageInvalid', 'ZIP 本地文件头缺失或损坏。', {
        name: entry.name
      });
    }
    const localFlags = readU16(data, offset + 6);
    const localMethod = readU16(data, offset + 8);
    const localCrc = readU32(data, offset + 14);
    const localCompressedSize = readU32(data, offset + 18);
    const localUncompressedSize = readU32(data, offset + 22);
    const nameLength = readU16(data, offset + 26);
    const extraLength = readU16(data, offset + 28);
    // Preserved entries keep their local record bytes verbatim on export, so
    // every field the raw copy retains must agree with the central directory.
    // A diverging local name could otherwise smuggle an unsafe path into the
    // rewritten package while the central directory stays clean.
    if (
      nameLength !== entry.nameBytes.length ||
      !entry.nameBytes.every((value, index) => data[offset + 30 + index] === value)
    ) {
      throw new PackageError('packageRejected', 'ZIP 本地文件头名称与中央目录不一致。', {
        name: entry.name
      });
    }
    if (localMethod !== entry.compressionMethod || localFlags !== entry.flagBits) {
      throw new PackageError('packageRejected', 'ZIP 本地文件头标志或压缩方法不一致。', {
        name: entry.name
      });
    }
    if (entry.flagBits & FLAG_DATA_DESCRIPTOR) {
      // With bit 3 the local header usually carries zeros; real values that
      // contradict the central directory are still a corruption signal.
      const contradicts =
        (localCrc !== 0 && localCrc !== entry.crc32) ||
        (localCompressedSize !== 0 && localCompressedSize !== entry.compressedSize) ||
        (localUncompressedSize !== 0 && localUncompressedSize !== entry.uncompressedSize);
      if (contradicts) {
        throw new PackageError('packageRejected', 'ZIP 本地文件头大小与中央目录矛盾。', {
          name: entry.name
        });
      }
    } else if (
      localCrc !== entry.crc32 ||
      localCompressedSize !== entry.compressedSize ||
      localUncompressedSize !== entry.uncompressedSize
    ) {
      throw new PackageError('packageRejected', 'ZIP 本地文件头大小与中央目录不一致。', {
        name: entry.name
      });
    }
    const headerEnd = offset + 30 + nameLength + extraLength;
    if (headerEnd > data.length) {
      throw new PackageError('packageInvalid', 'ZIP 本地文件头被截断。', {
        name: entry.name
      });
    }
    let dataEnd = headerEnd + entry.compressedSize;
    if (entry.flagBits & FLAG_DATA_DESCRIPTOR) {
      if (dataEnd + 12 > data.length) {
        throw new PackageError('packageInvalid', 'ZIP 数据描述符被截断。', {
          name: entry.name
        });
      }
      const hasSignature = readU32(data, dataEnd) === DATA_DESC_SIG;
      if (
        hasSignature &&
        dataEnd + 16 <= data.length &&
        dataDescriptorMatches(data, dataEnd + 4, entry)
      ) {
        dataEnd += 16;
      } else if (dataDescriptorMatches(data, dataEnd, entry)) {
        dataEnd += 12;
      } else if (hasSignature && dataEnd + 16 > data.length) {
        throw new PackageError('packageInvalid', 'ZIP 数据描述符被截断。', {
          name: entry.name
        });
      } else {
        throw new PackageError('packageRejected', 'ZIP 数据描述符与中央目录不一致。', {
          name: entry.name
        });
      }
    }
    if (dataEnd > data.length) {
      throw new PackageError('packageInvalid', 'ZIP 本地数据超出归档范围。', {
        name: entry.name
      });
    }
    if (offset < cdEnd && dataEnd > cdOffset) {
      throw new PackageError('packageInvalid', 'ZIP 本地记录与中央目录重叠。', {
        name: entry.name
      });
    }
    return {
      localRecord: data.subarray(offset, dataEnd),
      compressedData: data.subarray(headerEnd, headerEnd + entry.compressedSize)
    };
  }

  function parseZip(data: Uint8Array): ParsedZip {
    if (data.length < 22) {
      throw new PackageError('packageInvalid', 'Office 包不是有效的 ZIP。');
    }
    const eocd = findEocd(data);
    if (readU16(data, eocd + 4) !== 0 || readU16(data, eocd + 6) !== 0) {
      throw new PackageError('packageRejected', '拒绝多磁盘 ZIP 归档。');
    }
    const diskEntryCount = readU16(data, eocd + 8);
    const entryCount = readU16(data, eocd + 10);
    const cdSize = readU32(data, eocd + 12);
    const cdOffset = readU32(data, eocd + 16);
    const commentLength = readU16(data, eocd + 20);
    if (diskEntryCount !== entryCount) {
      throw new PackageError('packageInvalid', 'ZIP 中央目录条目数不一致。');
    }
    if (entryCount > MAX_ZIP_ENTRIES) {
      throw new PackageError('packageRejected', `包包含过多部件（${entryCount}）。`);
    }
    if (cdOffset === ZIP64 || cdSize === ZIP64) {
      throw new PackageError('packageRejected', '此内核配置不接受 ZIP64 包。');
    }
    const cdEnd = cdOffset + cdSize;
    if (cdOffset > eocd || cdEnd > eocd) {
      throw new PackageError('packageInvalid', 'ZIP 中央目录边界无效。');
    }
    const entries: ZipEntry[] = [];
    const seen = new Set<string>();
    let cursor = cdOffset;
    let uncompressedTotal = 0;
    for (let index = 0; index < entryCount; index += 1) {
      if (cursor + 46 > cdEnd || readU32(data, cursor) !== CENTRAL_SIG) {
        throw new PackageError('packageInvalid', 'ZIP 中央目录损坏。');
      }
      const versionMadeBy = readU16(data, cursor + 4);
      const versionNeeded = readU16(data, cursor + 6);
      const flagBits = readU16(data, cursor + 8);
      const compressionMethod = readU16(data, cursor + 10);
      const lastModTime = readU16(data, cursor + 12);
      const lastModDate = readU16(data, cursor + 14);
      const checksum = readU32(data, cursor + 16);
      const compressedSize = readU32(data, cursor + 20);
      const uncompressedSize = readU32(data, cursor + 24);
      const nameLength = readU16(data, cursor + 28);
      const extraLength = readU16(data, cursor + 30);
      const commentLen = readU16(data, cursor + 32);
      const internalAttr = readU16(data, cursor + 36);
      const externalAttr = readU32(data, cursor + 38);
      const localOffset = readU32(data, cursor + 42);
      const nextCursor = cursor + 46 + nameLength + extraLength + commentLen;
      if (nextCursor > cdEnd) {
        throw new PackageError('packageInvalid', 'ZIP 中央目录条目被截断。');
      }
      const nameBytes = data.subarray(cursor + 46, cursor + 46 + nameLength);
      const extra = data.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength);
      const comment = data.subarray(cursor + 46 + nameLength + extraLength, nextCursor);
      cursor = nextCursor;
      const rawName = decodeName(nameBytes, Boolean(flagBits & FLAG_UTF8));
      if (rawName.endsWith('/')) {
        continue;
      }
      const name = assertSafeZipName(rawName);
      if (seen.has(name)) {
        throw new PackageError('packageRejected', '包包含重复的部件名称。', {
          name
        });
      }
      if (flagBits & FLAG_ENCRYPTED) {
        throw new PackageError('packageRejected', '无法打开加密包。', { name });
      }
      if ([compressedSize, uncompressedSize, localOffset].includes(ZIP64)) {
        throw new PackageError('packageRejected', '此内核配置不接受 ZIP64 包。', { name });
      }
      if (uncompressedSize > MAX_PART_BYTES) {
        throw new PackageError('packageRejected', `部件 ${name} 超过大小限制。`);
      }
      if (compressionMethod === METHOD_STORE && compressedSize !== uncompressedSize) {
        throw new PackageError('packageInvalid', `存储的部件 ${name} 压缩与未压缩大小不一致。`);
      }
      if (
        uncompressedSize > 0 &&
        (compressedSize === 0 || uncompressedSize / compressedSize > MAX_COMPRESSION_RATIO)
      ) {
        throw new PackageError('packageRejected', `部件 ${name} 超过压缩比限制。`);
      }
      uncompressedTotal += uncompressedSize;
      if (uncompressedTotal > MAX_UNCOMPRESSED_BYTES) {
        throw new PackageError('packageRejected', '包解压后大小超过限制。');
      }
      const local = readLocalRecord(data, localOffset, cdOffset, cdEnd, {
        name,
        nameBytes,
        crc32: checksum,
        compressedSize,
        uncompressedSize,
        compressionMethod,
        flagBits
      });
      seen.add(name);
      entries.push({
        name,
        nameBytes,
        compressionMethod,
        flagBits,
        lastModTime,
        lastModDate,
        crc32: checksum,
        compressedSize,
        uncompressedSize,
        versionNeeded,
        versionMadeBy,
        internalAttr,
        externalAttr,
        extra,
        comment,
        compressedData: local.compressedData,
        localRecord: local.localRecord
      });
    }
    return { entries, comment: data.subarray(eocd + 22, eocd + 22 + commentLength) };
  }

  function readPartBytes(entry: ZipEntry, host: ZipHost): Uint8Array {
    let inflated: Uint8Array;
    if (entry.compressionMethod === METHOD_STORE) {
      inflated = entry.compressedData;
    } else {
      try {
        inflated = host.inflate(
          entry.compressedData,
          entry.compressionMethod,
          entry.uncompressedSize
        );
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ERR_BUFFER_TOO_LARGE'
        ) {
          throw new PackageError('packageInvalid', `部件 ${entry.name} 解压后大小异常。`);
        }
        throw error;
      }
    }
    if (inflated.length !== entry.uncompressedSize) {
      throw new PackageError('packageInvalid', `部件 ${entry.name} 解压后大小异常。`);
    }
    if (crc32(inflated) !== entry.crc32) {
      throw new PackageError('packageInvalid', `部件 ${entry.name} 未通过 CRC-32 校验。`);
    }
    return inflated;
  }

  function encodeName(name: string): Uint8Array {
    return new TextEncoder().encode(name);
  }

  function storedLocalRecord(name: string, payload: Uint8Array, checksum: number): Uint8Array {
    const nameBytes = encodeName(name);
    const record = new Uint8Array(30 + nameBytes.length + payload.length);
    writeU32(record, 0, LOCAL_SIG);
    writeU16(record, 4, 20);
    writeU16(record, 6, FLAG_UTF8);
    writeU16(record, 8, METHOD_STORE);
    writeU32(record, 14, checksum);
    writeU32(record, 18, payload.length);
    writeU32(record, 22, payload.length);
    writeU16(record, 26, nameBytes.length);
    record.set(nameBytes, 30);
    record.set(payload, 30 + nameBytes.length);
    return record;
  }

  function storedEntry(name: string, payload: Uint8Array): ZipEntry {
    const checksum = crc32(payload);
    const nameBytes = encodeName(name);
    return {
      name,
      nameBytes,
      compressionMethod: METHOD_STORE,
      flagBits: FLAG_UTF8,
      lastModTime: 0,
      lastModDate: 0,
      crc32: checksum,
      compressedSize: payload.length,
      uncompressedSize: payload.length,
      versionNeeded: 20,
      versionMadeBy: 0x031e,
      internalAttr: 0,
      externalAttr: 0,
      extra: new Uint8Array(),
      comment: new Uint8Array(),
      compressedData: payload,
      localRecord: storedLocalRecord(name, payload, checksum)
    };
  }

  function centralRecord(entry: ZipEntry, localOffset: number): Uint8Array {
    const record = new Uint8Array(
      46 + entry.nameBytes.length + entry.extra.length + entry.comment.length
    );
    writeU32(record, 0, CENTRAL_SIG);
    writeU16(record, 4, entry.versionMadeBy);
    writeU16(record, 6, entry.versionNeeded);
    writeU16(record, 8, entry.flagBits);
    writeU16(record, 10, entry.compressionMethod);
    writeU16(record, 12, entry.lastModTime);
    writeU16(record, 14, entry.lastModDate);
    writeU32(record, 16, entry.crc32);
    writeU32(record, 20, entry.compressedSize);
    writeU32(record, 24, entry.uncompressedSize);
    writeU16(record, 28, entry.nameBytes.length);
    writeU16(record, 30, entry.extra.length);
    writeU16(record, 32, entry.comment.length);
    writeU16(record, 36, entry.internalAttr);
    writeU32(record, 38, entry.externalAttr);
    writeU32(record, 42, localOffset);
    record.set(entry.nameBytes, 46);
    record.set(entry.extra, 46 + entry.nameBytes.length);
    record.set(entry.comment, 46 + entry.nameBytes.length + entry.extra.length);
    return record;
  }

  function writeZip(parsed: ParsedZip): Uint8Array {
    const locals: Uint8Array[] = [];
    const centrals: Uint8Array[] = [];
    let offset = 0;
    for (const entry of parsed.entries) {
      locals.push(entry.localRecord);
      centrals.push(centralRecord(entry, offset));
      offset += entry.localRecord.length;
    }
    const central = concatBytes(centrals);
    const eocd = new Uint8Array(22 + parsed.comment.length);
    writeU32(eocd, 0, EOCD_SIG);
    writeU16(eocd, 8, parsed.entries.length);
    writeU16(eocd, 10, parsed.entries.length);
    writeU32(eocd, 12, central.length);
    writeU32(eocd, 16, offset);
    writeU16(eocd, 20, parsed.comment.length);
    eocd.set(parsed.comment, 22);
    return concatBytes([...locals, central, eocd]);
  }

  function replaceZipParts(
    source: ParsedZip,
    replacements: Record<string, Uint8Array>
  ): {
    zip: ParsedZip;
    changedParts: string[];
    preservedParts: string[];
  } {
    const changed = new Map<string, Uint8Array>();
    for (const [name, payload] of Object.entries(replacements)) {
      changed.set(assertSafeZipName(name), payload);
    }
    const entries: ZipEntry[] = [];
    const changedParts: string[] = [];
    const preservedParts: string[] = [];
    const seen = new Set<string>();
    for (const entry of source.entries) {
      seen.add(entry.name);
      const replacement = changed.get(entry.name);
      if (!replacement) {
        preservedParts.push(entry.name);
        entries.push(entry);
        continue;
      }
      changedParts.push(entry.name);
      entries.push(storedEntry(entry.name, replacement));
    }
    for (const [name, payload] of changed) {
      if (!seen.has(name)) {
        changedParts.push(name);
        entries.push(storedEntry(name, payload));
      }
    }
    return { zip: { entries, comment: source.comment }, changedParts, preservedParts };
  }

  function zipFromParts(parts: Record<string, Uint8Array>): Uint8Array {
    return writeZip(replaceZipParts({ entries: [], comment: new Uint8Array() }, parts).zip);
  }

  function rawCompressedEqual(left: ZipEntry, right: ZipEntry): boolean {
    if (left.compressedData.length !== right.compressedData.length) {
      return false;
    }
    return (
      left.compressionMethod === right.compressionMethod &&
      left.crc32 === right.crc32 &&
      left.flagBits === right.flagBits &&
      left.lastModTime === right.lastModTime &&
      left.lastModDate === right.lastModDate &&
      left.compressedData.every((value, index) => value === right.compressedData[index])
    );
  }

  function requireEntry(zip: ParsedZip, name: string): ZipEntry {
    const entry = zip.entries.find((item) => item.name === name);
    if (!entry) {
      throw new PackageError('packageInvalid', `Office 包缺少 ${name}。`);
    }
    return entry;
  }

  return {
    normalizeZipName,
    assertSafeZipName,
    parseZip,
    readPartBytes,
    writeZip,
    replaceZipParts,
    zipFromParts,
    rawCompressedEqual,
    requireEntry
  };
}
