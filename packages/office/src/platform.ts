import type { KernelHost } from '@keeco/office-kernel';
import type { PdfFormatEngine } from './pdf-format.js';
import type { validateImage } from './images.js';

export interface OfficePlatform {
  host: KernelHost;
  now(): number;
  inflate(data: Uint8Array, maxBytes: number, expectedBytes?: number): Uint8Array;
  theme(id: string): Uint8Array;
  style?(format: 'docx' | 'xlsx', id: string): Uint8Array;
  pdf?: PdfFormatEngine;
  validateImage: typeof validateImage;
}
let installed: OfficePlatform | undefined;
/** Composition-time facilities, private to each trusted runtime. No business state. */
export function installOfficePlatform(platform: OfficePlatform): void {
  installed = platform;
}
export function officePlatform(): OfficePlatform {
  if (!installed) throw new Error('Office host facilities are not installed');
  return installed;
}
export function officeBytes(value: string | ArrayLike<number>, _encoding?: 'utf8'): Uint8Array {
  return typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
}
export function concatOfficeBytes(parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
export function equalOfficeBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
