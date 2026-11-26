import {
  attr,
  directChildren,
  parseXml,
  walkElements,
  type XmlElement
} from '@keeco/office-kernel';
import { OoxmlPackage } from './ooxml-package.js';
import { xlsxStylePart } from './xlsx-style.js';

const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
type Format = Record<string, string | number | boolean>;
export interface TableStyleRule {
  type: string;
  size: number;
  format: Format;
}
const child = (node: XmlElement, name: string) => directChildren(node, SHEET, name)[0];

/** Resolve workbook colors once, including the theme used by built-in table styles. */
export function tableStyleResolver(archive: OoxmlPackage) {
  const palette = [
    '#FFFFFF',
    '#000000',
    '#EEECE1',
    '#1F497D',
    '#4F81BD',
    '#C0504D',
    '#9BBB59',
    '#8064A2',
    '#4BACC6',
    '#F79646',
    '#0000FF',
    '#800080'
  ];
  const themePart = archive.names().find((name) => /^xl\/theme\/[^/]+\.xml$/.test(name));
  if (themePart) {
    const slots = [
      'lt1',
      'dk1',
      'lt2',
      'dk2',
      'accent1',
      'accent2',
      'accent3',
      'accent4',
      'accent5',
      'accent6',
      'hlink',
      'folHlink'
    ];
    walkElements(parseXml(archive.part(themePart)), (node) => {
      if (node.ns !== DRAWING || !slots.includes(node.localName)) return;
      const color = node.children.find((item): item is XmlElement => item.kind === 'element');
      const rgb = color && (attr(color, 'lastClr') ?? attr(color, 'val'));
      if (rgb && /^[0-9a-f]{6}$/i.test(rgb))
        palette[slots.indexOf(node.localName)] = `#${rgb.toUpperCase()}`;
    });
  }
  const tint = (hex: string, amount: number) =>
    '#' +
    [1, 3, 5]
      .map((start) => {
        const value = Number.parseInt(hex.slice(start, start + 2), 16);
        return Math.round(amount < 0 ? value * (1 + amount) : value + (255 - value) * amount)
          .toString(16)
          .padStart(2, '0');
      })
      .join('')
      .toUpperCase();
  const color = (node?: XmlElement): string | undefined => {
    if (!node) return undefined;
    const rgb = attr(node, 'rgb');
    const theme = attr(node, 'theme');
    const hex =
      rgb && /^[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(rgb)
        ? `#${rgb.slice(-6).toUpperCase()}`
        : theme !== undefined
          ? palette[Number(theme)]
          : undefined;
    return hex ? tint(hex, Number(attr(node, 'tint') ?? 0)) : undefined;
  };
  const path = xlsxStylePart(archive);
  const styles = path ? parseXml(archive.part(path)) : undefined;
  const dxfs = styles && child(styles, 'dxfs');
  const formats = dxfs
    ? directChildren(dxfs, SHEET, 'dxf').map((node) => {
        const format: Format = {};
        const font = child(node, 'font');
        if (font) {
          for (const [field, tag] of [
            ['bold', 'b'],
            ['italic', 'i'],
            ['underline', 'u']
          ] as const) {
            const flag = child(font, tag);
            if (flag) format[field] = !['0', 'false', 'none'].includes(attr(flag, 'val') ?? '1');
          }
          const text = color(child(font, 'color'));
          if (text) format['textColor'] = text;
        }
        const fill = child(node, 'fill');
        const pattern = fill && child(fill, 'patternFill');
        const background = pattern && color(child(pattern, 'fgColor'));
        if (background) format['fillColor'] = background;
        const border = child(node, 'border');
        if (
          border &&
          ['left', 'right', 'top', 'bottom'].some(
            (name) => attr(child(border, name) ?? border, 'style') === 'thin'
          )
        )
          format['border'] = 'thin';
        return format;
      })
    : [];
  const custom = new Map<string, TableStyleRule[]>();
  const catalog = styles && child(styles, 'tableStyles');
  for (const table of catalog ? directChildren(catalog, SHEET, 'tableStyle') : []) {
    custom.set(
      attr(table, 'name') ?? '',
      directChildren(table, SHEET, 'tableStyleElement').map((element) => ({
        type: attr(element, 'type') ?? '',
        size: Math.max(1, Number(attr(element, 'size') ?? 1) || 1),
        format: formats[Number(attr(element, 'dxfId'))] ?? {}
      }))
    );
  }
  return (name: string): TableStyleRule[] => {
    const declared = custom.get(name);
    if (declared) return declared;
    // These are the built-in styles offered by the toolbar. Colors follow the
    // workbook theme; imported custom styles use their differential formats.
    const spec: Record<string, { accent: number; light?: boolean; dark?: boolean }> = {
      TableStyleMedium2: { accent: 4 },
      TableStyleMedium4: { accent: 6 },
      TableStyleMedium9: { accent: 4, dark: true },
      TableStyleMedium11: { accent: 6, dark: true },
      TableStyleLight1: { accent: 1, light: true },
      TableStyleDark1: { accent: 1, dark: true }
    };
    const style = spec[name];
    if (!style) return [];
    const accent = palette[style.accent]!;
    const rule = (type: string, format: Format): TableStyleRule => ({ type, size: 1, format });
    return [
      rule('wholeTable', { fillColor: '#FFFFFF', textColor: '#000000' }),
      rule('firstRowStripe', { fillColor: tint(accent, style.light ? 0.95 : 0.8) }),
      rule('secondRowStripe', { fillColor: '#FFFFFF' }),
      rule('firstColumnStripe', { fillColor: tint(accent, 0.8) }),
      rule('secondColumnStripe', { fillColor: '#FFFFFF' }),
      rule('firstColumn', { bold: true }),
      rule('lastColumn', { bold: true }),
      rule('headerRow', {
        fillColor: style.light ? '#FFFFFF' : style.dark ? tint(accent, -0.25) : accent,
        textColor: style.light ? accent : '#FFFFFF',
        bold: true,
        border: 'thin'
      }),
      rule('totalRow', { bold: true, border: 'thin' })
    ];
  };
}
