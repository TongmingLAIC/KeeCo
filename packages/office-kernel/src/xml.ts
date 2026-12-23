import { concatBytes, utf8Decode, utf8Encode } from './bytes.js';
import { MAX_XML_ATTRIBUTES, MAX_XML_DEPTH, MAX_XML_NODES } from './host.js';
import { OfficeError } from './protocol.js';

export const NS = {
  presentation: 'http://schemas.openxmlformats.org/presentationml/2006/main',
  drawing: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  relationships: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  packageRelationships: 'http://schemas.openxmlformats.org/package/2006/relationships',
  contentTypes: 'http://schemas.openxmlformats.org/package/2006/content-types',
  chart: 'http://schemas.openxmlformats.org/drawingml/2006/chart',
  diagram: 'http://schemas.openxmlformats.org/drawingml/2006/diagram'
} as const;

export interface XmlAttribute {
  rawName: string;
  localName: string;
  ns: string;
  value: string;
  valueStart: number;
  valueEnd: number;
}

export interface XmlElement {
  kind: 'element';
  start: number;
  end: number;
  openEnd: number;
  closeStart: number;
  ns: string;
  localName: string;
  prefix: string;
  rawName: string;
  attrs: XmlAttribute[];
  children: XmlNode[];
}

export interface XmlText {
  kind: 'text';
  start: number;
  end: number;
  text: string;
}

export interface XmlOther {
  kind: 'other';
  start: number;
  end: number;
}

export type XmlNode = XmlElement | XmlText | XmlOther;

// XML forbids these code points in content; detecting them is the purpose of
// this regex, so the lint rule is suppressed locally rather than weakening
// the check.
// eslint-disable-next-line no-control-regex
const ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u;

function isNameStart(byte: number): boolean {
  return (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || byte === 58 || byte === 95;
}

function isNameChar(byte: number): boolean {
  return isNameStart(byte) || (byte >= 48 && byte <= 57) || byte === 45 || byte === 46;
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  return text.replace(/&([^;\s<]*);|&/g, (whole, entity: string | undefined) => {
    if (entity && Object.hasOwn(named, entity)) return named[entity]!;
    if (entity && /^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(entity)) {
      const value = entity.startsWith('#x')
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (
        [9, 10, 13].includes(value) ||
        (value >= 32 &&
          value <= 0x10ffff &&
          !(value >= 0xd800 && value <= 0xdfff) &&
          value !== 0xfffe &&
          value !== 0xffff)
      )
        return String.fromCodePoint(value);
    }
    throw new OfficeError('packageInvalid', `Unsupported or invalid XML entity ${whole}.`);
  });
}

export function escapeXmlText(text: string): string {
  if (ILLEGAL.test(text)) {
    throw new OfficeError(
      'operationInvalid',
      'Text contains characters that are illegal in XML 1.0.'
    );
  }
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;');
}

function textAt(bytes: Uint8Array, start: number, end: number): string {
  return utf8Decode(bytes.subarray(start, end));
}

function splitName(rawName: string): { prefix: string; localName: string } {
  const index = rawName.indexOf(':');
  return index === -1
    ? { prefix: '', localName: rawName }
    : { prefix: rawName.slice(0, index), localName: rawName.slice(index + 1) };
}

function resolve(prefix: string, scopes: Array<Map<string, string>>): string {
  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    const uri = scopes[index]?.get(prefix);
    if (uri !== undefined) {
      return uri;
    }
  }
  return prefix === 'xml' ? 'http://www.w3.org/XML/1998/namespace' : '';
}

function parseAttrs(bytes: Uint8Array, start: number): { attrs: XmlAttribute[]; cursor: number } {
  const attrs: XmlAttribute[] = [];
  const seen = new Set<string>();
  let cursor = start;
  while (cursor < bytes.length) {
    const byte = bytes[cursor] ?? 0;
    if (byte === 47 || byte === 62) {
      break;
    }
    if (byte <= 32) {
      cursor += 1;
      continue;
    }
    if (!isNameStart(byte)) {
      throw new OfficeError('packageInvalid', 'XML attribute name is invalid.');
    }
    const nameStart = cursor;
    cursor += 1;
    while (isNameChar(bytes[cursor] ?? 0)) {
      cursor += 1;
    }
    const rawName = textAt(bytes, nameStart, cursor);
    while (cursor < bytes.length && (bytes[cursor] ?? 0) <= 32) {
      cursor += 1;
    }
    if (bytes[cursor] !== 61) {
      throw new OfficeError('packageInvalid', "XML attribute is missing '='.");
    }
    cursor += 1;
    while (cursor < bytes.length && (bytes[cursor] ?? 0) <= 32) {
      cursor += 1;
    }
    const quote = bytes[cursor];
    if (quote !== 34 && quote !== 39) {
      throw new OfficeError('packageInvalid', 'XML attribute value must be quoted.');
    }
    cursor += 1;
    const valueStart = cursor;
    while (cursor < bytes.length && bytes[cursor] !== quote) {
      cursor += 1;
    }
    if (cursor >= bytes.length)
      throw new OfficeError('packageInvalid', 'XML attribute value is not terminated.');
    // A wide element with tens of thousands of attributes is quadratic to
    // dedupe and allocate; the per-element budget keeps parsing linear.
    if (seen.has(rawName)) throw new OfficeError('packageInvalid', 'Duplicate XML attribute.');
    seen.add(rawName);
    if (seen.size > MAX_XML_ATTRIBUTES) {
      throw new OfficeError('packageRejected', 'XML element exceeds the attribute limit.');
    }
    const valueEnd = cursor;
    cursor += 1;
    attrs.push({
      rawName,
      localName: splitName(rawName).localName,
      ns: '',
      value: decodeEntities(textAt(bytes, valueStart, valueEnd)),
      valueStart,
      valueEnd
    });
  }
  return { attrs, cursor };
}

function bindAttrs(attrs: XmlAttribute[], scopes: Array<Map<string, string>>): void {
  const declared = new Map(scopes[scopes.length - 1]);
  for (const attr of attrs) {
    if (attr.rawName === 'xmlns') {
      declared.set('', attr.value);
    } else if (attr.rawName.startsWith('xmlns:')) {
      declared.set(attr.rawName.slice(6), attr.value);
    }
  }
  scopes.push(declared);
  for (const attr of attrs) {
    const { prefix, localName } = splitName(attr.rawName);
    attr.localName = localName;
    if (attr.rawName === 'xmlns' || attr.rawName.startsWith('xmlns:')) {
      attr.ns = 'http://www.w3.org/2000/xmlns/';
      continue;
    }
    attr.ns = prefix ? resolve(prefix, scopes) : '';
  }
}

function parseNodes(
  bytes: Uint8Array,
  start: number,
  scopes: Array<Map<string, string>>,
  depth: number,
  stopName: string,
  budget: { nodes: number }
): { nodes: XmlNode[]; cursor: number } {
  if (depth > MAX_XML_DEPTH) {
    throw new OfficeError('packageRejected', 'XML nesting exceeds the limit.');
  }
  const nodes: XmlNode[] = [];
  // Every parsed node allocates a tree object; a 64 MiB part of tiny elements
  // would otherwise allocate gigabytes before any later stage runs. Reject at
  // the budget instead of letting allocation decide.
  const push = (node: XmlNode): void => {
    budget.nodes += 1;
    if (budget.nodes > MAX_XML_NODES) {
      throw new OfficeError('packageRejected', 'XML part exceeds the parsed-node limit.');
    }
    nodes.push(node);
  };
  let cursor = start;
  while (cursor < bytes.length) {
    if (bytes[cursor] !== 60) {
      const textStart = cursor;
      while (cursor < bytes.length && bytes[cursor] !== 60) {
        cursor += 1;
      }
      push({
        kind: 'text',
        start: textStart,
        end: cursor,
        text: decodeEntities(textAt(bytes, textStart, cursor))
      });
      continue;
    }
    if (bytes[cursor + 1] === 47) {
      if (!stopName) throw new OfficeError('packageInvalid', 'Unexpected XML closing tag.');
      let nameEnd = cursor + 2;
      while (isNameChar(bytes[nameEnd] ?? 0)) {
        nameEnd += 1;
      }
      const rawName = textAt(bytes, cursor + 2, nameEnd);
      if (stopName && rawName !== stopName) {
        throw new OfficeError('packageInvalid', 'XML end tag does not match the open tag.', {
          expected: stopName,
          actual: rawName
        });
      }
      return { nodes, cursor };
    }
    if (bytes[cursor + 1] === 33 || bytes[cursor + 1] === 63) {
      const otherStart = cursor;
      if (bytes[cursor + 1] === 33 && bytes[cursor + 2] === 45 && bytes[cursor + 3] === 45) {
        cursor += 4;
        while (!(bytes[cursor] === 45 && bytes[cursor + 1] === 45 && bytes[cursor + 2] === 62)) {
          if (cursor + 2 >= bytes.length) {
            throw new OfficeError('packageInvalid', 'XML comment is not terminated.');
          }
          cursor += 1;
        }
        cursor += 3;
      } else if (bytes[cursor + 1] === 33 && bytes[cursor + 2] === 91) {
        throw new OfficeError(
          'packageRejected',
          'CDATA sections inside OPC XML are rejected for this profile.'
        );
      } else if (bytes[cursor + 1] === 33) {
        throw new OfficeError('packageRejected', 'XML declarations and entities are rejected.');
      } else {
        cursor += 2;
        while (!(bytes[cursor] === 63 && bytes[cursor + 1] === 62)) {
          if (cursor + 1 >= bytes.length) {
            throw new OfficeError(
              'packageInvalid',
              'XML processing instruction is not terminated.'
            );
          }
          cursor += 1;
        }
        cursor += 2;
      }
      push({ kind: 'other', start: otherStart, end: cursor });
      continue;
    }
    const openStart = cursor;
    cursor += 1;
    const nameStart = cursor;
    if (!isNameStart(bytes[cursor] ?? 0)) {
      throw new OfficeError('packageInvalid', 'XML element name is invalid.');
    }
    cursor += 1;
    while (isNameChar(bytes[cursor] ?? 0)) {
      cursor += 1;
    }
    const rawName = textAt(bytes, nameStart, cursor);
    const parsed = parseAttrs(bytes, cursor);
    cursor = parsed.cursor;
    const selfClosing = bytes[cursor] === 47;
    if (selfClosing) {
      cursor += 1;
    }
    if (bytes[cursor] !== 62) {
      throw new OfficeError('packageInvalid', 'XML start tag is not terminated.');
    }
    cursor += 1;
    bindAttrs(parsed.attrs, scopes);
    const { prefix, localName } = splitName(rawName);
    const ns = resolve(prefix, scopes);
    if (selfClosing) {
      scopes.pop();
      push({
        kind: 'element',
        start: openStart,
        end: cursor,
        openEnd: cursor,
        closeStart: cursor,
        ns,
        localName,
        prefix,
        rawName,
        attrs: parsed.attrs,
        children: []
      });
      continue;
    }
    const inner = parseNodes(bytes, cursor, scopes, depth + 1, rawName, budget);
    const closeStart = inner.cursor;
    let closeEnd = closeStart;
    if (bytes[closeEnd] === 60 && bytes[closeEnd + 1] === 47) {
      while (closeEnd < bytes.length && bytes[closeEnd] !== 62) {
        closeEnd += 1;
      }
      if (closeEnd >= bytes.length)
        throw new OfficeError('packageInvalid', 'XML closing tag is not terminated.');
      closeEnd += 1;
    } else {
      throw new OfficeError('packageInvalid', 'XML element is not closed.', { name: rawName });
    }
    scopes.pop();
    push({
      kind: 'element',
      start: openStart,
      end: closeEnd,
      openEnd: cursor,
      closeStart,
      ns,
      localName,
      prefix,
      rawName,
      attrs: parsed.attrs,
      children: inner.nodes
    });
    cursor = closeEnd;
  }
  if (stopName) {
    throw new OfficeError('packageInvalid', 'XML element is not closed.', { name: stopName });
  }
  return { nodes, cursor };
}

function assertUtf8XmlDeclaration(declaration: string): void {
  const match = /\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(declaration);
  const declared = match?.[1] ?? match?.[2];
  if (declared !== undefined && declared.toLowerCase() !== 'utf-8') {
    throw new OfficeError('packageRejected', 'Only UTF-8 XML parts are accepted.');
  }
}

export function parseXml(bytes: Uint8Array): XmlElement {
  // The bounded prefix may end inside a multibyte character. Keep that last
  // character buffered; parseNodes validates the complete text below.
  const head = new TextDecoder('utf-8', { fatal: true })
    .decode(bytes.subarray(0, 400), { stream: bytes.length > 400 })
    .toLowerCase();
  if (head.includes('<!doctype') || head.includes('<!entity')) {
    throw new OfficeError('packageRejected', 'XML DTD and external entities are rejected.');
  }
  const headDeclaration = /^\s*<\?xml(?=[\s?])([\s\S]*?)\?>/.exec(head);
  if (headDeclaration?.[1]) {
    assertUtf8XmlDeclaration(headDeclaration[1]);
  }
  const scopes = [
    new Map([
      ['', ''],
      ['xml', 'http://www.w3.org/XML/1998/namespace']
    ])
  ];
  const parsed = parseNodes(bytes, 0, scopes, 0, '', { nodes: 0 });
  for (const node of parsed.nodes) {
    if (node.kind !== 'other') continue;
    if (/^<\?xml(?=[\s?])/i.test(textAt(bytes, node.start, Math.min(node.end, node.start + 6)))) {
      assertUtf8XmlDeclaration(textAt(bytes, node.start + 5, node.end - 2));
    }
  }
  const roots = parsed.nodes.filter((node): node is XmlElement => node.kind === 'element');
  const root = roots[0];
  if (
    !root ||
    roots.length !== 1 ||
    parsed.nodes.some((node) => node.kind === 'text' && node.text.trim() !== '')
  ) {
    throw new OfficeError('packageInvalid', 'XML part must have exactly one root element.');
  }
  return root;
}

export function walkElements(root: XmlElement, visit: (element: XmlElement) => void): void {
  visit(root);
  for (const child of root.children) {
    if (child.kind === 'element') {
      walkElements(child, visit);
    }
  }
}

export function elementsByNs(root: XmlElement, ns: string, localName: string): XmlElement[] {
  const found: XmlElement[] = [];
  walkElements(root, (element) => {
    if (element.ns === ns && element.localName === localName) {
      found.push(element);
    }
  });
  return found;
}

export function directChildren(element: XmlElement, ns: string, localName: string): XmlElement[] {
  return element.children.filter(
    (child): child is XmlElement =>
      child.kind === 'element' && child.ns === ns && child.localName === localName
  );
}

export function attr(element: XmlElement, localName: string, ns = ''): string | undefined {
  return element.attrs.find((item) => item.localName === localName && item.ns === ns)?.value;
}

export function applyBytePatches(
  source: Uint8Array,
  patches: Array<{ start: number; end: number; bytes: Uint8Array }>
): Uint8Array {
  const ordered = [...patches].sort((left, right) => left.start - right.start);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (previous && current && current.start < previous.end) {
      throw new OfficeError('fidelityViolation', 'Source patches overlap and cannot be applied.');
    }
  }
  const chunks: Uint8Array[] = [];
  let cursor = 0;
  for (const patch of ordered) {
    if (patch.start < cursor || patch.end > source.length || patch.start > patch.end) {
      throw new OfficeError('fidelityViolation', 'Source patch is outside the part.');
    }
    chunks.push(source.subarray(cursor, patch.start));
    chunks.push(patch.bytes);
    cursor = patch.end;
  }
  chunks.push(source.subarray(cursor));
  return concatBytes(chunks);
}

export function drawingPrefix(root: XmlElement): string {
  const match = root.attrs.find(
    (item) => item.value === NS.drawing && item.rawName.startsWith('xmlns:')
  );
  if (match) {
    return match.rawName.slice(6);
  }
  return 'a';
}

export function serializeParagraph(
  prefix: string,
  runs: Array<{ text: string; lang?: string; fontSizeHundredths?: number }>
): string {
  const body = runs
    .map((run) => {
      const escaped = escapeXmlText(run.text);
      const space =
        run.text.startsWith(' ') || run.text.endsWith(' ') ? ` xml:space="preserve"` : '';
      const size = run.fontSizeHundredths !== undefined ? ` sz="${run.fontSizeHundredths}"` : '';
      return `<${prefix}:r><${prefix}:rPr lang="${escapeXmlText(run.lang ?? 'zh-CN')}"${size}/><${prefix}:t${space}>${escaped}</${prefix}:t></${prefix}:r>`;
    })
    .join('');
  return `<${prefix}:p>${body}</${prefix}:p>`;
}

export function utf8(text: string): Uint8Array {
  return utf8Encode(text);
}
