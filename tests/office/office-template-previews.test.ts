import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const templates = new URL(
  '../../packages/plugins/src/modules/office/kernel/templates/',
  import.meta.url
);
const gallery = new URL(
  '../../packages/plugins/src/modules/office/client/assets/template-thumbnails/',
  import.meta.url
);

it('keeps a gallery image for every shipped template, named after the file it was made from', () => {
  const shipped = new Map(
    readdirSync(templates)
      .filter((name) => /\.(pptx|docx|xlsx)$/.test(name))
      .map((name) => [
        name,
        createHash('sha256')
          .update(readFileSync(new URL(name, templates)))
          .digest('hex')
      ])
  );
  expect(shipped.size).toBeGreaterThan(0);
  // The first page is <file>.<digest>.<ext>; later pages add .page-N before the extension.
  const images = readdirSync(gallery);
  const firstPages = images.filter((name) => !name.includes('.page-'));
  expect(new Set(firstPages.map((name) => name.split('.').slice(0, 2).join('.')))).toEqual(
    new Set(shipped.keys())
  );
  for (const name of images) {
    const [file, digest] = [name.split('.').slice(0, 2).join('.'), name.split('.')[2]];
    expect(shipped.has(file!), `${name} was made from a file that is no longer shipped`).toBe(true);
    expect(digest, `${name} is stale: run node scripts/office-template-previews.mjs`).toBe(
      shipped.get(file!)
    );
  }
});
