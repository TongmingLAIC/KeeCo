import '@keeco/document';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { PdfFormatEngine } from './pdf-format.js';
import { validateImage } from './images.js';
import { installOfficePlatform } from './platform.js';
installOfficePlatform({
  host: createNodeHost(),
  now: () => performance.now(),
  inflate: (data, maxBytes) => new Uint8Array(inflateRawSync(data, { maxOutputLength: maxBytes })),
  theme: (id) =>
    new Uint8Array(readFileSync(new URL(`../../office-kernel/themes/${id}.pptx`, import.meta.url))),
  style: (format, id) =>
    new Uint8Array(
      readFileSync(new URL(`../../office-kernel/themes/${id}.${format}`, import.meta.url))
    ),
  pdf: new PdfFormatEngine(),
  validateImage
});
