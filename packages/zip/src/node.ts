import { inflateRawSync } from 'node:zlib';
import { createZipCodec, MAX_PART_BYTES, type ZipHost } from './index.js';
const METHOD_DEFLATE = 8;
export const nodeZipHost: ZipHost = {
  inflate(data, method, expectedBytes) {
    if (method !== METHOD_DEFLATE) {
      throw new Error(`Unsupported zip compression method ${method}.`);
    }
    const maxOutputLength =
      expectedBytes !== undefined && Number.isSafeInteger(expectedBytes) && expectedBytes >= 0
        ? Math.min(MAX_PART_BYTES, Math.max(1, expectedBytes))
        : MAX_PART_BYTES;
    return new Uint8Array(inflateRawSync(data, { maxOutputLength }));
  }
};
class InvalidArchive extends Error {
  constructor(
    readonly code: 'packageInvalid' | 'packageRejected',
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
  }
}
export const { parseZip, readPartBytes, zipFromParts } = createZipCodec(InvalidArchive);
