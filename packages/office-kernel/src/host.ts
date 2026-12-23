export interface KernelHost {
  sha256(data: Uint8Array): string;
  inflate(data: Uint8Array, method: number, expectedBytes?: number): Uint8Array;
  asset?(id: string): Uint8Array;
  /** Shipped theme package. Rearrange reads this file and refuses to rebuild the theme in code. */
  themePackage?(id: string): Uint8Array;
}

export {
  MAX_ZIP_ENTRIES,
  MAX_PART_BYTES,
  MAX_UNCOMPRESSED_BYTES,
  MAX_COMPRESSION_RATIO
} from '@keeco/zip';
export const MAX_XML_DEPTH = 64;
export const MAX_XML_ATTRIBUTES = 512;
export const MAX_XML_NODES = 500_000;
