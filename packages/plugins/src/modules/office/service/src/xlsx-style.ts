import { packagePath as posix } from './package-path.js';
import {
  OfficeError,
  applyBytePatches,
  attr,
  directChildren,
  escapeXmlText,
  parseXml,
  type XmlElement
} from '@keeco/office-kernel';
import type { OoxmlPackage } from './ooxml-package.js';

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const STYLE_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml';
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const decode = (value: Uint8Array): string => new TextDecoder().decode(value);
const escaped = (value: string): string => escapeXmlText(value).replaceAll('"', '&quot;');
const children = (node: XmlElement, local: string): XmlElement[] => directChildren(node, NS, local);
const child = (node: XmlElement, local: string): XmlElement | undefined => children(node, local)[0];
const name = (prefix: string, local: string): string => (prefix ? `${prefix}:${local}` : local);

export interface XlsxStylePatch {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** Double underline (u val="double"); mutually exclusive with underline. */
  doubleUnderline?: boolean;
  strike?: boolean;
  /** Vertical alignment of the run text; baseline clears a super/subscript. */
  vertAlign?: 'superscript' | 'subscript' | 'baseline';
  wrapText?: boolean;
  fontSizePt?: number;
  fontName?: string;
  textColor?: string;
  fillColor?: string;
  /** OOXML fill patternType (gray125, lightUp, ...). 'solid'/'none' behave like
   *  a plain fillColor; other patterns use fillColor as the pattern ink. */
  fillPattern?: string;
  align?: string;
  vertical?: string;
  /** Excel textRotation: 0–90 counter-clockwise, 91–180 clockwise, 255 stacked. */
  textRotation?: number;
  /** Horizontal indent level (alignment@indent), 0–250; 0 clears it. */
  indent?: number;
  /** Shrink the text to fit the column width instead of wrapping (shrinkToFit). */
  shrinkToFit?: boolean;
  /** Text reading order: 0 context, 1 left-to-right, 2 right-to-left. */
  readingOrder?: number;
  /** Cell protection: locked (default true in Excel) and hidden formula. */
  locked?: boolean;
  formulaHidden?: boolean;
  border?: string;
  /** Diagonal cell rule: 'up', 'down' or 'both' draw a thin diagonal line;
   *  'none' clears it. */
  diagonalBorder?: 'up' | 'down' | 'both' | 'none';
  numberFormat?: string;
  /** Named cell style already stored in the workbook, such as Header or Total. */
  styleName?: string;
}

export function parseXlsxStylePatch(raw: unknown): XlsxStylePatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new OfficeError('operationInvalid', 'Spreadsheet style must be an object.');
  const value = raw as Record<string, unknown>;
  const validText = (item: unknown, max: number, empty = false) =>
    typeof item === 'string' &&
    (empty || item.trim().length > 0) &&
    [...item].length <= max &&
    [...item].every((character) => {
      const code = character.codePointAt(0)!;
      return (
        code === 9 ||
        code === 10 ||
        code === 13 ||
        (code >= 32 &&
          code <= 0x10ffff &&
          !(code >= 0xd800 && code <= 0xdfff) &&
          code !== 0xfffe &&
          code !== 0xffff)
      );
    });
  const tests: Record<string, (item: unknown) => boolean> = {
    ...Object.fromEntries(
      [
        'bold',
        'italic',
        'underline',
        'doubleUnderline',
        'strike',
        'wrapText',
        'shrinkToFit',
        'locked',
        'formulaHidden'
      ].map((key) => [key, (item: unknown) => typeof item === 'boolean'])
    ),
    fontSizePt: (item) =>
      typeof item === 'number' && Number.isFinite(item) && item >= 1 && item <= 409,
    // Empty clears the explicit typeface (Clear Formats reverts to the base font).
    fontName: (item) => validText(item, 128, true),
    textColor: (item) => typeof item === 'string' && /^#[\da-f]{6}$/i.test(item),
    fillColor: (item) =>
      item === 'transparent' || (typeof item === 'string' && /^#[\da-f]{6}$/i.test(item)),
    fillPattern: (item) =>
      typeof item === 'string' &&
      [
        'solid',
        'none',
        'gray125',
        'gray0625',
        'lightGray',
        'mediumGray',
        'darkGray',
        'lightUp',
        'lightDown',
        'lightHorizontal',
        'lightVertical',
        'lightTrellis',
        'darkUp',
        'darkDown',
        'darkHorizontal',
        'darkVertical',
        'darkTrellis'
      ].includes(item),
    align: (item) =>
      typeof item === 'string' && ['left', 'center', 'right', 'justify', 'general'].includes(item),
    vertical: (item) => typeof item === 'string' && ['top', 'center', 'bottom'].includes(item),
    textRotation: (item) =>
      typeof item === 'number' &&
      Number.isInteger(item) &&
      ((item >= 0 && item <= 180) || item === 255),
    indent: (item) =>
      typeof item === 'number' && Number.isInteger(item) && item >= 0 && item <= 250,
    readingOrder: (item) =>
      typeof item === 'number' && Number.isInteger(item) && [0, 1, 2].includes(item),
    vertAlign: (item) =>
      typeof item === 'string' && ['superscript', 'subscript', 'baseline'].includes(item),
    border: (item) =>
      typeof item === 'string' &&
      ['', 'thin', 'medium', 'thick', 'dashed', 'dotted', 'double'].includes(item),
    diagonalBorder: (item) =>
      typeof item === 'string' && ['up', 'down', 'both', 'none'].includes(item),
    numberFormat: (item) => validText(item, 256, true),
    styleName: (item) => validText(item, 128)
  };
  if (
    !Object.keys(value).length ||
    Object.entries(value).some(([key, item]) => !Object.hasOwn(tests, key) || !tests[key]!(item))
  )
    throw new OfficeError('operationInvalid', 'Spreadsheet style property is invalid.');
  if (typeof value['styleName'] === 'string' && Object.keys(value).length > 1)
    throw new OfficeError('operationInvalid', '样式名不能和其它样式项一起写。');
  return value as XlsxStylePatch;
}

/** cellXfs index for a named style. The index is a spreadsheet format id, not an entity id. */
export function namedCellStyleIndex(styles: Uint8Array, styleName: string): number {
  const root = parseXml(styles);
  const catalog = child(root, 'cellStyles');
  const named = catalog?.children.find(
    (item): item is XmlElement =>
      item.kind === 'element' && item.localName === 'cellStyle' && attr(item, 'name') === styleName
  );
  const xfId = named ? attr(named, 'xfId') : undefined;
  const styleXfs = child(root, 'cellStyleXfs');
  const cellXfs = child(root, 'cellXfs');
  const styleXf = xfId !== undefined ? children(styleXfs ?? root, 'xf')[Number(xfId)] : undefined;
  if (!named || !styleXf || !cellXfs)
    throw new OfficeError('operationInvalid', `样式 ${styleName} 不在这份工作簿里。`);
  const same = (left: XmlElement, right: XmlElement, key: string) =>
    (attr(left, key) ?? '0') === (attr(right, key) ?? '0');
  const index = children(cellXfs, 'xf').findIndex(
    (item) =>
      attr(item, 'xfId') === xfId &&
      same(item, styleXf, 'numFmtId') &&
      same(item, styleXf, 'fontId') &&
      same(item, styleXf, 'fillId') &&
      same(item, styleXf, 'borderId')
  );
  if (index < 0)
    throw new OfficeError('packageInvalid', `样式 ${styleName} 没有可套用的单元格格式。`);
  return index;
}

/** OPC relationship targets, style indexes and numFmtIds are file-format identifiers, not entity IDs. */
export function xlsxStylePart(archive: OoxmlPackage): string | undefined {
  const root = parseXml(archive.part('xl/_rels/workbook.xml.rels'));
  const entries = directChildren(root, PKG, 'Relationship').filter(
    (node) => attr(node, 'Type') === REL
  );
  if (entries.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has multiple style relationships.');
  const entry = entries[0];
  if (!entry) return undefined;
  const target = attr(entry, 'Target') ?? '';
  const path = target.startsWith('/')
    ? posix.normalize(target.slice(1))
    : posix.normalize(posix.join('xl', target));
  if (
    attr(entry, 'TargetMode') === 'External' ||
    !target ||
    /[\\?#%]/.test(target) ||
    path.startsWith('../') ||
    !archive.has(path)
  )
    throw new OfficeError('packageInvalid', 'Workbook style relationship is invalid.');
  return path;
}

type Definition = { source: Uint8Array; node: XmlElement; xml: string };
function definition(source: Uint8Array, node: XmlElement): Definition {
  return { source, node, xml: decode(source.subarray(node.start, node.end)) };
}
function standalone(xml: string): Definition {
  const source = encode(xml);
  return definition(source, parseXml(source));
}
function open(node: XmlElement, changes: Record<string, string> = {}): string {
  const attrs = new Map(node.attrs.map((item) => [item.rawName, item.value]));
  for (const [key, value] of Object.entries(changes)) attrs.set(key, value);
  return `<${node.rawName}${[...attrs].map(([key, value]) => ` ${key}="${escaped(value)}"`).join('')}>`;
}
function leaf(prefix: string, local: string, attrs: Record<string, string> = {}): string {
  return `<${name(prefix, local)}${Object.entries(attrs)
    .map(([key, value]) => ` ${key}="${escaped(value)}"`)
    .join('')}/>`;
}
/** Change only explicitly requested children; keep extension nodes and attributes verbatim. */
function edited(
  record: Definition,
  attrs: Record<string, string>,
  replacements: Record<string, string>
): string {
  const { source, node } = record;
  const pending = new Map(Object.entries(replacements));
  const pieces: string[] = [];
  const seen = new Set<string>();
  const order =
    node.localName === 'xf'
      ? ['alignment', 'protection', 'extLst']
      : node.localName === 'border'
        ? [
            'start',
            'end',
            'left',
            'right',
            'top',
            'bottom',
            'diagonal',
            'vertical',
            'horizontal',
            'extLst'
          ]
        : ['extLst'];
  const flushBefore = (local: string) => {
    const position = order.indexOf(local);
    if (position < 0) return;
    for (const [key, value] of pending) {
      const index = order.indexOf(key);
      if (local === 'extLst' || (index >= 0 && index < position)) {
        pieces.push(value);
        pending.delete(key);
      }
    }
  };
  for (const current of node.children) {
    if (current.kind === 'element' && current.ns === NS) flushBefore(current.localName);
    if (
      current.kind === 'element' &&
      current.ns === NS &&
      Object.hasOwn(replacements, current.localName)
    ) {
      if (seen.has(current.localName))
        throw new OfficeError('packageInvalid', 'Duplicate style properties.');
      seen.add(current.localName);
      pieces.push(pending.get(current.localName) ?? '');
      pending.delete(current.localName);
    } else {
      if (current.kind === 'element' && current.ns === NS && current.localName === 'extLst') {
        pieces.push(...pending.values());
        pending.clear();
      }
      pieces.push(decode(source.subarray(current.start, current.end)));
    }
  }
  pieces.push(...pending.values());
  return `${open(node, attrs)}${pieces.join('')}</${node.rawName}>`;
}

const GROUPS = [
  'numFmts',
  'fonts',
  'fills',
  'borders',
  'cellStyleXfs',
  'cellXfs',
  'cellStyles',
  'dxfs',
  'tableStyles',
  'colors',
  'extLst'
];
const DEFAULTS: Record<string, readonly string[]> = {
  fonts: [`<font xmlns="${NS}"><sz val="11"/><name val="Calibri"/></font>`],
  fills: [
    `<fill xmlns="${NS}"><patternFill patternType="none"/></fill>`,
    `<fill xmlns="${NS}"><patternFill patternType="gray125"/></fill>`
  ],
  borders: [`<border xmlns="${NS}"><left/><right/><top/><bottom/><diagonal/></border>`],
  cellXfs: [`<xf xmlns="${NS}" numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`],
  cellStyleXfs: [`<xf xmlns="${NS}" numFmtId="0" fontId="0" fillId="0" borderId="0"/>`]
};
const MEMBERS: Record<string, string> = {
  fonts: 'font',
  fills: 'fill',
  borders: 'border',
  cellXfs: 'xf',
  cellStyleXfs: 'xf',
  numFmts: 'numFmt'
};

/** Copy-on-write registry: existing styles are never modified, including styles used by other sheets. */
export class XlsxStyleRegistry {
  private readonly root: XmlElement;
  private readonly records = new Map<string, Definition[]>();
  private readonly appended = new Map<string, string[]>();
  private readonly indexes = new Map<string, Map<string, number>>();
  private readonly cache = new Map<number, number>();

  constructor(
    private readonly source: Uint8Array,
    private readonly patch: XlsxStylePatch
  ) {
    const originalRoot = parseXml(source);
    if (originalRoot.end === originalRoot.openEnd) {
      source = applyBytePatches(source, [
        {
          start: originalRoot.start,
          end: originalRoot.end,
          bytes: encode(`${open(originalRoot)}</${originalRoot.rawName}>`)
        }
      ]);
      this.source = source;
    }
    this.root = parseXml(source);
    if (this.root.ns !== NS || this.root.localName !== 'styleSheet')
      throw new OfficeError('packageInvalid', 'Workbook styles root is invalid.');
    for (const [group, member] of Object.entries(MEMBERS)) {
      const containers = children(this.root, group);
      if (containers.length > 1)
        throw new OfficeError('packageInvalid', 'Duplicate style collection.');
      const nodes = containers[0] ? children(containers[0], member) : [];
      if (nodes.length > 65_000)
        throw new OfficeError('unsupportedFeature', 'Style collection exceeds the edit budget.');
      const records = nodes.map((node) => definition(source, node));
      this.records.set(group, records);
      this.appended.set(group, []);
      if (!records.length && DEFAULTS[group]) {
        this.appended.set(group, [...DEFAULTS[group]!]);
        this.records.set(group, DEFAULTS[group]!.map(standalone));
      }
      this.indexes.set(
        group,
        new Map(this.records.get(group)!.map((record, index) => [record.xml, index]))
      );
    }
  }

  private add(group: string, xml: string): number {
    const indexes = this.indexes.get(group)!;
    const prior = indexes.get(xml);
    if (prior !== undefined) return prior;
    const additions = this.appended.get(group)!;
    // Default records already occupy the same indexes in records and additions.
    const originals = child(this.root, group)
      ? children(child(this.root, group)!, MEMBERS[group]!).length
      : 0;
    if (originals + additions.length >= 65_000)
      throw new OfficeError('unsupportedFeature', 'Style collection exceeds the edit budget.');
    additions.push(xml);
    const index = originals + additions.length - 1;
    indexes.set(xml, index);
    return index;
  }

  derive(style: number): number {
    const cached = this.cache.get(style);
    if (cached !== undefined) return cached;
    const base = this.records.get('cellXfs')![style];
    if (!base) throw new OfficeError('packageInvalid', 'Cell style index is invalid.');
    const parent = this.records.get('cellStyleXfs')![Number(attr(base.node, 'xfId') ?? 0)];
    const component = (group: string, key: string, apply: string): Definition => {
      const owner =
        ['0', 'false'].includes(attr(base.node, apply) ?? '') && parent ? parent.node : base.node;
      const id = Number(attr(owner, key) ?? (parent ? attr(parent.node, key) : undefined) ?? 0);
      const record = this.records.get(group)![id];
      if (!record)
        throw new OfficeError('packageInvalid', 'Cell style component index is invalid.');
      return record;
    };
    const attributes: Record<string, string> = {};
    const replacements: Record<string, string> = {};
    const patch = this.patch;
    const fontChanges: Record<string, string> = {};
    const font = component('fonts', 'fontId', 'applyFont');
    for (const [key, local] of [
      ['bold', 'b'],
      ['italic', 'i'],
      ['strike', 'strike']
    ] as const)
      if (patch[key] !== undefined)
        fontChanges[local] = leaf(font.node.prefix, local, { val: patch[key] ? '1' : '0' });
    // Underline and double underline share `w:u`; double wins when both are set.
    if (patch.doubleUnderline !== undefined || patch.underline !== undefined) {
      const double = patch.doubleUnderline === true;
      const single = patch.underline === true;
      fontChanges['u'] = leaf(font.node.prefix, 'u', {
        val: double ? 'double' : single ? 'single' : 'none'
      });
    }
    if (patch.fontSizePt !== undefined)
      fontChanges['sz'] = leaf(font.node.prefix, 'sz', { val: String(patch.fontSizePt) });
    if (patch.fontName === '') {
      // Clear Formats reverts to the workbook's base font: drop the explicit
      // name and scheme instead of pinning yet another typeface.
      fontChanges['name'] = '';
      fontChanges['scheme'] = '';
    } else if (patch.fontName !== undefined) {
      fontChanges['name'] = leaf(font.node.prefix, 'name', { val: patch.fontName });
      fontChanges['scheme'] = ''; // Explicit names must not be overridden by a theme font scheme.
    }
    if (patch.textColor !== undefined)
      fontChanges['color'] = leaf(font.node.prefix, 'color', {
        rgb: `FF${patch.textColor.slice(1).toUpperCase()}`
      });
    if (patch.vertAlign !== undefined)
      fontChanges['vertAlign'] =
        patch.vertAlign === 'baseline'
          ? ''
          : leaf(font.node.prefix, 'vertAlign', { val: patch.vertAlign });
    if (Object.keys(fontChanges).length) {
      attributes['fontId'] = String(this.add('fonts', edited(font, {}, fontChanges)));
      attributes['applyFont'] = '1';
    }
    if (patch.fillColor !== undefined || patch.fillPattern !== undefined) {
      const fill = component('fills', 'fillId', 'applyFill');
      const patternType =
        patch.fillColor === 'transparent' ? 'none' : (patch.fillPattern ?? 'solid');
      // A pattern-only change keeps the current ink colour rather than dropping it.
      const existingFg = child(fill.node, 'patternFill');
      const existingRgb = existingFg && attr(child(existingFg, 'fgColor') ?? existingFg, 'rgb');
      const fgColor = patch.fillColor ? `FF${patch.fillColor.slice(1).toUpperCase()}` : existingRgb;
      const fg =
        patternType !== 'none' && fgColor
          ? leaf(fill.node.prefix, 'fgColor', { rgb: fgColor })
          : '';
      const bg = leaf(fill.node.prefix, 'bgColor', { indexed: '64' });
      const pattern =
        patternType === 'none'
          ? leaf(fill.node.prefix, 'patternFill', { patternType: 'none' })
          : `<${name(fill.node.prefix, 'patternFill')} patternType="${patternType}">${fg}${bg}</${name(fill.node.prefix, 'patternFill')}>`;
      attributes['fillId'] = String(
        this.add('fills', edited(fill, {}, { patternFill: pattern, gradientFill: '' }))
      );
      attributes['applyFill'] = '1';
    }
    if (patch.border !== undefined) {
      const border = component('borders', 'borderId', 'applyBorder');
      const changes = Object.fromEntries(
        [
          'left',
          'right',
          'top',
          'bottom',
          ...(patch.border === '' ? ['diagonal', 'vertical', 'horizontal'] : [])
        ].map((edge) => [
          edge,
          patch.border === ''
            ? leaf(border.node.prefix, edge)
            : `<${name(border.node.prefix, edge)} style="${patch.border}">${leaf(border.node.prefix, 'color', { auto: '1' })}</${name(border.node.prefix, edge)}>`
        ])
      );
      attributes['borderId'] = String(this.add('borders', edited(border, {}, changes)));
      attributes['applyBorder'] = '1';
    }
    if (patch.diagonalBorder !== undefined) {
      const border = component('borders', 'borderId', 'applyBorder');
      const up = patch.diagonalBorder === 'up' || patch.diagonalBorder === 'both';
      const down = patch.diagonalBorder === 'down' || patch.diagonalBorder === 'both';
      // diagonalUp/diagonalDown are attributes on <border>; the <diagonal>
      // child carries the line style. Clear both flags for 'none'.
      const diagonal =
        patch.diagonalBorder === 'none'
          ? leaf(border.node.prefix, 'diagonal')
          : `<${name(border.node.prefix, 'diagonal')} style="thin">${leaf(border.node.prefix, 'color', { auto: '1' })}</${name(border.node.prefix, 'diagonal')}>`;
      attributes['borderId'] = String(
        this.add(
          'borders',
          edited(
            border,
            { diagonalUp: up ? '1' : '0', diagonalDown: down ? '1' : '0' },
            {
              diagonal
            }
          )
        )
      );
      attributes['applyBorder'] = '1';
    }
    if (
      patch.align !== undefined ||
      patch.vertical !== undefined ||
      patch.textRotation !== undefined ||
      patch.wrapText !== undefined ||
      patch.indent !== undefined ||
      patch.shrinkToFit !== undefined ||
      patch.readingOrder !== undefined
    ) {
      const owner =
        ['0', 'false'].includes(attr(base.node, 'applyAlignment') ?? '') && parent ? parent : base;
      const alignment = child(owner.node, 'alignment');
      const values: Record<string, string> = {};
      // Alignment can move from a named style into cellXfs. Preserve its inherited
      // namespace declarations as well as attributes when crossing that boundary.
      if (alignment && owner !== base) {
        const collect = (node: XmlElement) => {
          if (node.start > alignment.start || node.end < alignment.end) return;
          for (const attribute of node.attrs)
            if (attribute.rawName === 'xmlns' || attribute.rawName.startsWith('xmlns:'))
              values[attribute.rawName] = attribute.value;
          for (const descendant of node.children)
            if (descendant.kind === 'element') collect(descendant);
        };
        collect(this.root);
      }
      if (patch.align !== undefined) values['horizontal'] = patch.align;
      if (patch.vertical !== undefined) values['vertical'] = patch.vertical;
      if (patch.textRotation !== undefined) values['textRotation'] = String(patch.textRotation);
      if (patch.wrapText !== undefined) values['wrapText'] = patch.wrapText ? '1' : '0';
      // Excel stores the indent only alongside a left/right alignment; 0 clears it.
      if (patch.indent !== undefined) values['indent'] = String(patch.indent);
      if (patch.shrinkToFit !== undefined) values['shrinkToFit'] = patch.shrinkToFit ? '1' : '0';
      if (patch.readingOrder !== undefined) values['readingOrder'] = String(patch.readingOrder);
      replacements['alignment'] = alignment
        ? edited(definition(owner.source, alignment), values, {})
        : leaf(base.node.prefix, 'alignment', values);
      attributes['applyAlignment'] = '1';
    }
    if (patch.locked !== undefined || patch.formulaHidden !== undefined) {
      const owner =
        ['0', 'false'].includes(attr(base.node, 'applyProtection') ?? '') && parent ? parent : base;
      const protection = child(owner.node, 'protection');
      const values: Record<string, string> = {};
      if (protection && owner !== base) {
        for (const attribute of protection.attrs)
          if (attribute.rawName === 'xmlns' || attribute.rawName.startsWith('xmlns:'))
            values[attribute.rawName] = attribute.value;
      }
      if (patch.locked !== undefined) values['locked'] = patch.locked ? '1' : '0';
      if (patch.formulaHidden !== undefined) values['hidden'] = patch.formulaHidden ? '1' : '0';
      replacements['protection'] = protection
        ? edited(definition(owner.source, protection), values, {})
        : leaf(base.node.prefix, 'protection', values);
      attributes['applyProtection'] = '1';
    }
    if (patch.numberFormat !== undefined) {
      const builtins: Record<string, number> = {
        '': 0,
        General: 0,
        '0': 1,
        '0.00': 2,
        '0%': 9,
        '0.00%': 10,
        '@': 49
      };
      let id = Object.hasOwn(builtins, patch.numberFormat)
        ? builtins[patch.numberFormat]
        : undefined;
      if (id === undefined) {
        const formats = this.records.get('numFmts')!;
        const existing = formats.find(
          (record) => attr(record.node, 'formatCode') === patch.numberFormat
        );
        id = existing
          ? Number(attr(existing.node, 'numFmtId'))
          : Math.max(163, ...formats.map((record) => Number(attr(record.node, 'numFmtId')))) + 1;
        if (!Number.isInteger(id) || id < 164 || id > 65535)
          throw new OfficeError('unsupportedFeature', 'Number format IDs exceed the edit budget.');
        if (!existing)
          this.add(
            'numFmts',
            leaf(this.root.prefix, 'numFmt', {
              numFmtId: String(id),
              formatCode: patch.numberFormat
            })
          );
      }
      attributes['numFmtId'] = String(id);
      attributes['applyNumberFormat'] = '1';
    }
    const result = this.add('cellXfs', edited(base, attributes, replacements));
    this.cache.set(style, result);
    return result;
  }

  finish(): Uint8Array {
    const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
    const insertions = new Map<number, string[]>();
    for (const group of GROUPS) {
      const additions = this.appended.get(group) ?? [];
      if (!additions.length) continue;
      const container = child(this.root, group);
      const markup = additions.join('');
      if (container) {
        const count = children(container, MEMBERS[group]!).length + additions.length;
        const inner =
          container.end === container.openEnd
            ? ''
            : decode(this.source.subarray(container.openEnd, container.closeStart));
        patches.push({
          start: container.start,
          end: container.end,
          bytes: encode(
            `${open(container, { count: String(count) })}${inner}${markup}</${container.rawName}>`
          )
        });
      } else {
        const next = this.root.children.find(
          (node) =>
            node.kind === 'element' &&
            node.ns === NS &&
            GROUPS.indexOf(node.localName) > GROUPS.indexOf(group)
        );
        const offset = next?.start ?? this.root.closeStart;
        const parts = insertions.get(offset) ?? [];
        parts.push(
          `<${name(this.root.prefix, group)} count="${additions.length}">${markup}</${name(this.root.prefix, group)}>`
        );
        insertions.set(offset, parts);
      }
    }
    for (const [offset, parts] of insertions)
      patches.push({ start: offset, end: offset, bytes: encode(parts.join('')) });
    return patches.length
      ? applyBytePatches(
          this.source,
          patches.sort((a, b) => a.start - b.start || a.end - b.end)
        )
      : this.source;
  }
}

export function prepareXlsxStyles(archive: OoxmlPackage): {
  path: string;
  source: Uint8Array;
  parts: Record<string, Uint8Array>;
} {
  const existing = xlsxStylePart(archive);
  if (existing) return { path: existing, source: archive.part(existing), parts: {} };
  let path = 'xl/styles.xml';
  for (let index = 1; archive.has(path); index++) {
    if (index > 1000) throw new OfficeError('unsupportedFeature', 'Too many style package parts.');
    path = `xl/styles${index}.xml`;
  }
  const relationSource = archive.part('xl/_rels/workbook.xml.rels');
  const relations = parseXml(relationSource);
  const ids = new Set(
    directChildren(relations, PKG, 'Relationship').map((node) => attr(node, 'Id'))
  );
  let id = 1;
  while (ids.has(`rId${id}`)) id++;
  const relationMarkup = leaf(relations.prefix, 'Relationship', {
    Id: `rId${id}`,
    Type: REL,
    Target: posix.relative('xl', path)
  });
  const contentSource = archive.part('[Content_Types].xml');
  const types = parseXml(contentSource);
  if (relations.ns !== PKG || types.ns !== CT)
    throw new OfficeError('packageInvalid', 'Workbook package metadata is invalid.');
  const append = (source: Uint8Array, node: XmlElement, markup: string): Uint8Array =>
    node.end === node.openEnd
      ? encode(`${open(node)}${markup}</${node.rawName}>`)
      : applyBytePatches(source, [
          { start: node.closeStart, end: node.closeStart, bytes: encode(markup) }
        ]);
  return {
    path,
    source: encode(`<styleSheet xmlns="${NS}"></styleSheet>`),
    parts: {
      'xl/_rels/workbook.xml.rels': append(relationSource, relations, relationMarkup),
      '[Content_Types].xml': append(
        contentSource,
        types,
        leaf(types.prefix, 'Override', { PartName: `/${path}`, ContentType: STYLE_TYPE })
      )
    }
  };
}
