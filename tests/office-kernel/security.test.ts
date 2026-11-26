import { expect, test } from 'vitest';
import { OfficeError } from '../../packages/plugins/src/modules/office/kernel/src/protocol.js';
import {
  parseZip,
  rawCompressedEqual,
  replaceZipParts,
  writeZip,
  zipFromParts
} from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { attr, parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';
import {
  crc32,
  utf8Encode,
  writeU16,
  writeU32
} from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { capture } from './host.js';
import { c1Presentation, titleElementId } from './fixtures.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { testHost } from './host.js';

test('path traversal ZIP names are rejected', () => {
  const zip = zipFromParts({ 'ppt/slides/slide1.xml': utf8Encode('<a/>') });
  const parsed = parseZip(zip);
  const hijack = parsed.entries[0];
  expect(hijack).toBeTruthy();
  hijack!.name = '../secret.xml';
  expect(() => parseZip(zipFromParts({ '../secret.xml': utf8Encode('x') }))).toThrow(OfficeError);
});

test('DTD and entity XML is rejected', () => {
  const error = capture(() =>
    parseXml(
      utf8Encode(
        `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root>&xxe;</root>`
      )
    )
  );
  expect(error).toBeInstanceOf(OfficeError);
  expect((error as OfficeError).code).toBe('packageRejected');
});

test('XML header inspection preserves multibyte characters at its byte boundary', () => {
  for (const character of ['é', '中', '😀']) {
    for (let partial = 1; partial < utf8Encode(character).length; partial += 1) {
      const text = 'a'.repeat(400 - 3 - partial) + character + '尾';
      const root = parseXml(utf8Encode(`<a>${text}</a>`));
      expect(root.children[0]).toMatchObject({ kind: 'text', text });
    }
  }
  const malformed = utf8Encode(`<a>${'a'.repeat(396)}中</a>`);
  malformed[400] = 255;
  expect(() => parseXml(malformed)).toThrow();
});

test('duplicate part names are rejected', () => {
  const zip = zipFromParts({ 'ppt/a.xml': utf8Encode('<a/>'), 'ppt/b.xml': utf8Encode('<b/>') });
  const parsed = parseZip(zip);
  const first = parsed.entries[0];
  expect(first).toBeTruthy();
  parsed.entries.push({ ...first! });
  const error = capture(() => parseZip(writeZip(parsed)));
  expect(error).toBeInstanceOf(OfficeError);
  expect((error as OfficeError).code).toBe('packageRejected');
});

test('unsafe zip names are rejected at write time', () => {
  const error = capture(() => zipFromParts({ '../../etc/passwd': utf8Encode('no') }));
  expect(error).toBeInstanceOf(OfficeError);
  expect((error as OfficeError).code).toBe('packageRejected');
});

test('truncated XML and hidden declarations fail promptly', () => {
  for (const xml of [
    '<a key',
    '<a key= ',
    '<a key="x',
    '<a></a',
    '<a/><b/>',
    '<a/>tail',
    '<a/> </a>',
    '<a key="1" key="2"/>',
    ' '.repeat(500) + '<!DOCTYPE a><a/>'
  ]) {
    expect(() => parseXml(utf8Encode(xml)), `expected rejection: ${xml}`).toThrow(OfficeError);
  }
});

test('numeric XML entities decode once and unqualified attributes are namespace exact', () => {
  const root = parseXml(
    utf8Encode('<a xmlns:r="urn:r" r:id="relation" id="native">&#x1F600;&#65;&amp;lt;</a>')
  );
  expect(attr(root, 'id')).toBe('native');
  expect(attr(root, 'id', 'urn:r')).toBe('relation');
  const child = root.children[0];
  expect(child?.kind === 'text').toBe(true);
  expect((child as { text: string }).text).toBe('😀A&lt;');
  for (const value of ['&#0;', '&#xD800;', '&#1114112;', '&unknown;', '&']) {
    expect(() => parseXml(utf8Encode(`<a>${value}</a>`)), `expected rejection: ${value}`).toThrow(
      OfficeError
    );
  }
});

test('checks encoding only in the XML declaration and terminates processing instructions at ?>', () => {
  const textDoc = parseXml(
    utf8Encode(
      '<?xml version="1.0" encoding="UTF-8"?><sst><si><t>Use encoding="GBK" or encoding=\'latin1\'</t></si></sst>'
    )
  );
  expect(textDoc.localName).toBe('sst');
  expect(
    parseXml(utf8Encode('<!-- encoding="ISO-8859-1" --><root encoding="GBK"/>')).localName
  ).toBe('root');
  expect(parseXml(utf8Encode('<?mso-app expr="a>b"?><root/>')).localName).toBe('root');

  for (const rejected of [
    '<?xml version="1.0" encoding="ISO-8859-1"?><root/>',
    "<?xml version='1.0' encoding='UTF-16'?><root/>",
    '<?xml version="1.0" encoding="utf-8-extra"?><root/>',
    `<?xml version="1.0"${' '.repeat(420)} encoding="latin1"?><root/>`,
    '<?mso-app broken><root/>'
  ]) {
    expect(() => parseXml(utf8Encode(rejected)), `expected rejection: ${rejected}`).toThrow(
      OfficeError
    );
  }
});

// --- review 2: raw ZIP names are validated BEFORE normalization -------------

interface RawEntry {
  name: string;
  payload: Uint8Array;
}

/** Hand-written ZIP records (STORE method): local and central headers carry
 *  the SAME raw name bytes — exactly the shape of the both-headers-agree
 *  attack, where normalization must not launder the name into safety. */
function rawRecordZip(entries: RawEntry[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = utf8Encode(entry.name);
    const local = new Uint8Array(30 + name.length + entry.payload.length);
    writeU32(local, 0, 0x04034b50);
    writeU16(local, 4, 20);
    writeU16(local, 6, 0);
    writeU16(local, 8, 0); // stored
    writeU32(local, 14, crc32(entry.payload));
    writeU32(local, 18, entry.payload.length);
    writeU32(local, 22, entry.payload.length);
    writeU16(local, 26, name.length);
    local.set(name, 30);
    local.set(entry.payload, 30 + name.length);
    const central = new Uint8Array(46 + name.length);
    writeU32(central, 0, 0x02014b50);
    writeU16(central, 4, 20);
    writeU16(central, 6, 20);
    writeU16(central, 8, 0);
    writeU16(central, 10, 0);
    writeU32(central, 16, crc32(entry.payload));
    writeU32(central, 20, entry.payload.length);
    writeU32(central, 24, entry.payload.length);
    writeU16(central, 28, name.length);
    writeU32(central, 42, offset);
    central.set(name, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const centralDirectory = centrals.reduce((total, chunk) => total + chunk.length, 0);
  const eocd = new Uint8Array(22);
  writeU32(eocd, 0, 0x06054b50);
  writeU16(eocd, 8, entries.length);
  writeU16(eocd, 10, entries.length);
  writeU32(eocd, 12, centralDirectory);
  writeU32(eocd, 16, offset);
  const out = new Uint8Array(offset + centralDirectory + 22);
  let at = 0;
  for (const chunk of [...locals, ...centrals, eocd]) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function expectPackageRejected(zip: Uint8Array, messageFragment: RegExp): OfficeError {
  const error = capture(() => parseZip(zip));
  expect(error).toBeInstanceOf(OfficeError);
  const officeError = error as OfficeError;
  expect(officeError.code).toBe('packageRejected');
  expect(officeError.message).toMatch(messageFragment);
  return officeError;
}

test('an absolute raw name present in both headers is rejected before normalization', () => {
  expectPackageRejected(
    rawRecordZip([
      { name: 'ppt/slides/slide1.xml', payload: utf8Encode('<a/>') },
      { name: '/tmp/bad.bin', payload: utf8Encode('smuggled') }
    ]),
    /absolute or UNC-style/
  );
});

test('a backslash-rooted raw name is rejected before normalization', () => {
  expectPackageRejected(
    rawRecordZip([{ name: '\\tmp\\bad.bin', payload: utf8Encode('smuggled') }]),
    /absolute or UNC-style/
  );
});

test('NUL bytes in a raw name are rejected', () => {
  expectPackageRejected(
    rawRecordZip([{ name: 'ba\u0000d.bin', payload: utf8Encode('smuggled') }]),
    /control characters/
  );
});

test('raw traversal segments are rejected before normalization', () => {
  expectPackageRejected(
    rawRecordZip([{ name: '..\\evil.bin', payload: utf8Encode('smuggled') }]),
    /escapes the package root/
  );
});

test('a drive-letter raw name is rejected', () => {
  expectPackageRejected(
    rawRecordZip([{ name: 'C:evil.bin', payload: utf8Encode('smuggled') }]),
    /drive letter/
  );
});

test('a legal unknown raw part survives a full edit byte-for-byte', () => {
  // Positive control for the same guard: an unknown-but-legal part whose
  // local and central records agree keeps its raw record through an edit,
  // and a legal name is NOT laundered or rewritten.
  const source = parseZip(c1Presentation());
  const payload = utf8Encode('kernel raw part bytes');
  const withSafe = replaceZipParts(source, { 'ppt/safe.bin': payload });
  const packageBytes = writeZip(withSafe.zip);
  const opened = openDocument(packageBytes, testHost);
  const elementId = titleElementId(inspectDocument(opened));
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'replaceTextRange',
        elementId,
        range: { startScalar: 0, endScalar: 4 },
        expectedText: '季度总结',
        text: '季度复盘',
        stylePolicy: 'inheritRangeStart'
      }
    ],
    testHost
  );
  expect(candidate.certificate.status).toBe('preserved');
  const before = parseZip(packageBytes);
  const after = parseZip(candidate.output);
  const safeBefore = before.entries.find((item) => item.name === 'ppt/safe.bin');
  const safeAfter = after.entries.find((item) => item.name === 'ppt/safe.bin');
  expect(safeBefore && safeAfter).toBeTruthy();
  expect(Array.from(safeBefore!.localRecord)).toEqual(Array.from(safeAfter!.localRecord));
  expect(rawCompressedEqual(safeBefore!, safeAfter!)).toBe(true);
  expect(Array.from(safeBefore!.compressedData)).toEqual(Array.from(payload));
});

// --- review 1.3: per-element attribute and node budgets are enforced --------

test('an element exceeding the per-element attribute budget is rejected', () => {
  // MAX_XML_ATTRIBUTES = 512; one more attribute than the budget must fail
  // parsing outright (the old O(n^2) dedupe passed 80k attributes here).
  const attrs = Array.from({ length: 513 }, (_, index) => `k${index}="v${index}"`).join(' ');
  expect(() => parseXml(utf8Encode(`<a ${attrs}/>`))).toThrow(OfficeError);
  const atBudget = Array.from({ length: 512 }, (_, index) => `k${index}="v${index}"`).join(' ');
  expect(() => parseXml(utf8Encode(`<a ${atBudget}/>`))).not.toThrow();
});

test('an XML document exceeding the node budget is rejected', () => {
  // MAX_XML_NODES = 500000; 501000 sibling nodes must trip the node budget
  // during parsing (allocation is refused before it happens).
  const nodes = Array.from({ length: 501_000 }, () => '<x/>').join('');
  expect(() => parseXml(utf8Encode(`<r>${nodes}</r>`))).toThrow(OfficeError);
});

test('an XML document deeper than the depth budget is rejected', () => {
  const depth = 65; // MAX_XML_DEPTH = 64
  const open = '<d>'.repeat(depth);
  const close = '</d>'.repeat(depth);
  expect(() => parseXml(utf8Encode(open + close))).toThrow(OfficeError);
  expect(() => parseXml(utf8Encode('<d>'.repeat(64) + '</d>'.repeat(64)))).not.toThrow();
});
