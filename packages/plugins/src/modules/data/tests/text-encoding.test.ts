import { expect, it } from 'vitest';
import { decodeTextSource } from '../host/text-encoding.js';
import { parseTable } from '../csv.js';

/** The GBK two-byte sequences the sample text needs; ASCII passes through. */
function encodeGbk(text: string): Buffer {
  const table: Record<string, number[]> = {
    称: [0xb3, 0xc6],
    名: [0xc3, 0xfb],
    值: [0xd6, 0xb5],
    张: [0xd5, 0xc5],
    三: [0xc8, 0xfd]
  };
  const bytes: number[] = [];
  for (const symbol of text) {
    if (symbol.codePointAt(0)! < 0x80) {
      bytes.push(symbol.codePointAt(0)!);
      continue;
    }
    const entry = table[symbol];
    if (!entry) throw new Error(`missing GBK sample for ${symbol}`);
    bytes.push(...entry);
  }
  return Buffer.from(bytes);
}

function utf16le(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

function utf16be(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
}

function utf8Bom(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
}

it('decodes plain UTF-8 text', () => {
  expect(decodeTextSource(Buffer.from('名称,值\n张三,1', 'utf8'))).toBe('名称,值\n张三,1');
});

it('strips a UTF-8 byte order mark from the first column', () => {
  const text = decodeTextSource(utf8Bom('名称,值\n张三,1'));
  expect(text).toBe('名称,值\n张三,1');
  expect(parseTable(text).columns).toEqual(['名称', '值']);
});

it('decodes GBK text exported by Excel or WPS', () => {
  const text = decodeTextSource(encodeGbk('称名,值\r\n张三,1'));
  expect(text).toBe('称名,值\r\n张三,1');
  expect(parseTable(text)).toEqual({
    columns: ['称名', '值'],
    rows: [{ 称名: '张三', 值: '1' }]
  });
});

it('decodes UTF-16 little-endian "Unicode text"', () => {
  expect(decodeTextSource(utf16le('名称,值\n张三,1'))).toBe('名称,值\n张三,1');
});

it('decodes UTF-16 big-endian text', () => {
  expect(decodeTextSource(utf16be('名称,值\n张三,1'))).toBe('名称,值\n张三,1');
});

it('keeps GBK CRLF line endings and quoted fields intact', () => {
  const text = decodeTextSource(encodeGbk('称名,值\r\n"张,三",1'));
  expect(text).toBe('称名,值\r\n"张,三",1');
  expect(parseTable(text).rows).toEqual([{ 称名: '张,三', 值: '1' }]);
});

it('refuses binary content instead of decoding it into text', () => {
  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52
  ]);
  expect(() => decodeTextSource(png)).toThrow('data_source_format_unsupported');
  expect(() => decodeTextSource(Buffer.alloc(0))).toThrow('data_source_format_unsupported');
});
