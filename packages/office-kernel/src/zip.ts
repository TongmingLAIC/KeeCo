import { createZipCodec } from '@keeco/zip';
import { OfficeError } from './protocol.js';
export type { ZipEntry, ParsedZip } from '@keeco/zip';
export const {
  normalizeZipName,
  assertSafeZipName,
  parseZip,
  readPartBytes,
  writeZip,
  replaceZipParts,
  zipFromParts,
  rawCompressedEqual,
  requireEntry
} = createZipCodec(OfficeError);
