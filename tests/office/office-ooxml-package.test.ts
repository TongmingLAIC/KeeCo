import '../../packages/office/src/node-platform.js';
import { describe, expect, test } from 'vitest';
import { parseZip, zipFromParts } from '@keeco/office-kernel';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

const encoder = new TextEncoder();

function fixture(): Uint8Array {
  return zipFromParts({
    'word/document.xml': encoder.encode('<w:document>old</w:document>'),
    'word/styles.xml': encoder.encode('<w:styles/>'),
    'custom/payload.bin': Uint8Array.from([0, 1, 2, 255])
  });
}

describe('bounded OOXML package access', () => {
  test('reads a CRC-checked part and keeps unmodified local records intact', () => {
    const original = fixture();
    const packageFile = new OoxmlPackage(original);
    expect(new TextDecoder().decode(packageFile.part('word/document.xml'))).toBe(
      '<w:document>old</w:document>'
    );
    const updated = packageFile.replace(
      'word/document.xml',
      encoder.encode('<w:document>new</w:document>')
    );
    const oldEntries = new Map(parseZip(original).entries.map((entry) => [entry.name, entry]));
    const newEntries = new Map(parseZip(updated).entries.map((entry) => [entry.name, entry]));
    for (const name of ['word/styles.xml', 'custom/payload.bin']) {
      expect(newEntries.get(name)?.localRecord).toEqual(oldEntries.get(name)?.localRecord);
    }
    expect(new TextDecoder().decode(new OoxmlPackage(updated).part('word/document.xml'))).toBe(
      '<w:document>new</w:document>'
    );
  });

  test('leaves exact bytes alone on no-op and refuses missing or corrupt parts', () => {
    const original = fixture();
    const packageFile = new OoxmlPackage(original);
    expect(packageFile.replace('word/document.xml', packageFile.part('word/document.xml'))).toBe(
      original
    );
    expect(() => packageFile.part('word/missing.xml')).toThrow();
    const corrupt = Buffer.from(original);
    const offset = corrupt.indexOf(Buffer.from('old'));
    expect(offset).toBeGreaterThan(0);
    corrupt[offset] = 0x78;
    expect(() => new OoxmlPackage(corrupt).part('word/document.xml')).toThrow();
  });

  test('adds related OOXML parts in one bounded rewrite while preserving unrelated records', () => {
    const original = fixture();
    const updated = new OoxmlPackage(original).replaceParts({
      'word/styles.xml': encoder.encode('<w:styles><w:style/></w:styles>'),
      'word/_rels/document.xml.rels': encoder.encode('<Relationships/>')
    });
    const before = new Map(parseZip(original).entries.map((entry) => [entry.name, entry]));
    const after = new Map(parseZip(updated).entries.map((entry) => [entry.name, entry]));
    expect(after.get('custom/payload.bin')?.localRecord).toEqual(
      before.get('custom/payload.bin')?.localRecord
    );
    expect(after.has('word/_rels/document.xml.rels')).toBe(true);
    expect(new OoxmlPackage(updated).replaceParts({})).toBe(updated);
  });
});
