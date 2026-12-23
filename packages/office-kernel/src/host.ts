export interface KernelHost {
  sha256(data: Uint8Array): string;
  inflate(data: Uint8Array, method: number, expectedBytes?: number): Uint8Array;
  asset?(id: string): Uint8Array;
  /** Shipped theme package. Rearrange reads this file and refuses to rebuild the theme in code. */
  themePackage?(id: string): Uint8Array;
}

export const MAX_ZIP_ENTRIES = 10_000;
export const MAX_PART_BYTES = 64 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
export const MAX_COMPRESSION_RATIO = 100;
export const MAX_XML_DEPTH = 64;
export const MAX_XML_ATTRIBUTES = 512;
export const MAX_XML_NODES = 500_000;
