import type { CalculatedCell } from './xlsx-calculation.js';

const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const face = 'Microsoft YaHei';
const colors = {
  dk1: '243749',
  lt1: 'FFFFFF',
  dk2: '1C4056',
  lt2: 'F1F6FA',
  accent1: '235B95',
  accent2: '39827C',
  accent3: 'D69142',
  accent4: '906499',
  accent5: 'B9574B',
  accent6: '547C96',
  hlink: '235B95',
  folHlink: '745994'
};
const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
const typefaces = `<a:latin typeface="${face}"/><a:ea typeface="${face}"/><a:cs typeface=""/>`;
export const draftTheme =
  '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="KeeCo"><a:themeElements>' +
  '<a:clrScheme name="KeeCo">' +
  Object.entries(colors)
    .map(([slot, color]) => `<a:${slot}><a:srgbClr val="${color}"/></a:${slot}>`)
    .join('') +
  `</a:clrScheme><a:fontScheme name="KeeCo"><a:majorFont>${typefaces}</a:majorFont><a:minorFont>${typefaces}</a:minorFont></a:fontScheme>` +
  `<a:fmtScheme name="KeeCo"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>` +
  [6350, 12700, 19050].map((w) => `<a:ln w="${w}">${fill}</a:ln>`).join('') +
  `</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst>` +
  `<a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

export function draftWorksheet(title?: string) {
  return (
    `<worksheet xmlns="${ns}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>` +
    '<sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>' +
    '<sheetFormatPr defaultColWidth="16" defaultRowHeight="23" customHeight="1"/>' +
    (title
      ? `<sheetData><row r="1" ht="36"><c r="A1" t="inlineStr" s="${titleStyle}"><is><t>${title}</t></is></c></row></sheetData>`
      : '<sheetData/>') +
    '<pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/>' +
    '<pageSetup paperSize="9" fitToHeight="0"/></worksheet>'
  );
}

function font(color: string, size = 10, bold = false) {
  return `<font>${bold ? '<b/>' : ''}<sz val="${size}"/><color rgb="FF${color}"/><name val="${face}"/></font>`;
}

function xf(fontId: number, fillId = 0, numFmtId = 0, align = 'left', borderId = 0) {
  const wrap =
    (align === 'left' || align === 'center') && fontId !== 1 && fontId !== 5 ? ' wrapText="1"' : '';
  const indent = (align === 'left' || align === 'right') && fontId !== 1 ? ' indent="1"' : '';
  return (
    `<xf fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" numFmtId="${numFmtId}"` +
    ' applyFont="1" applyFill="1" applyBorder="1" applyNumberFormat="1" applyAlignment="1">' +
    `<alignment vertical="center" horizontal="${align}"${wrap}${indent}/></xf>`
  );
}

const named = {
  Normal: xf(0, 0, 0, 'general'),
  Title: xf(1),
  Header: xf(2, 2, 0, 'center'),
  Total: xf(4, 4, 0, 'general', 1),
  数字: xf(0, 0, 4, 'right'),
  百分比: xf(0, 0, 10, 'right'),
  日期: xf(0, 0, 164, 'right')
};
const styles = Object.values(named).map((xml, id) => xml.replace('<xf ', `<xf xfId="${id}" `));
const automatic = (xml: string) => styles.push(xml.replace('<xf ', '<xf xfId="0" ')) - 1;
const titleStyle = automatic(named.Title);
const heading = automatic(named.Header);
const bands = [0, 3, 4].map((fill) => {
  const total = fill === 4;
  const border = total ? 1 : 0;
  return {
    text: automatic(xf(total ? 4 : 0, fill, 0, 'left', border)),
    numbers: [3, 0].map(
      (ink) =>
        new Map(
          [0, 3, 4, 10].map((format) => [
            format,
            automatic(xf(total ? 4 : ink, fill, format, 'right', border))
          ])
        )
    )
  };
});
const tableNumbers = new Map(
  [3, 4, 10].map((id) => [id, automatic(`<xf numFmtId="${id}" applyNumberFormat="1"/>`)])
);
const noteHeading = automatic(xf(4));
const noteText = automatic(xf(5));

export const draftStyles =
  `<styleSheet xmlns="${ns}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>` +
  '<fonts count="6">' +
  font(colors.dk1) +
  font('16354B', 15, true) +
  font(colors.lt1, 10, true) +
  font(colors.accent1) +
  font('124E52', 10, true) +
  font('476174') +
  '</fonts>' +
  '<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
  [colors.dk2, colors.lt2, 'DFF1EE']
    .map(
      (color) =>
        `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`
    )
    .join('') +
  '</fills>' +
  `<borders count="2"><border/><border><top style="thin"><color rgb="FF${colors.accent2}"/></top></border></borders>` +
  `<cellStyleXfs count="${Object.keys(named).length}">${Object.values(named).join('')}</cellStyleXfs>` +
  `<cellXfs count="${styles.length}">${styles.join('')}</cellXfs>` +
  `<cellStyles count="${Object.keys(named).length}">` +
  Object.keys(named)
    .map((name, id) => `<cellStyle name="${name}" xfId="${id}"${id ? '' : ' builtinId="0"'}/>`)
    .join('') +
  '</cellStyles></styleSheet>';

interface Cell {
  cell: string;
  row: number;
  column: number;
  value: string;
  type: string;
  formula: string;
  style: number;
}

function lengthUnits(value: string) {
  let length = 0;
  for (const ch of value) length += ch.charCodeAt(0) > 255 ? 2.2 : 1.08;
  return length;
}

const textCell = (cell: Cell) => !cell.formula && ['inlineStr', 's', 'str'].includes(cell.type);

function numberFormat(name: string, value: number, formula: string) {
  if (
    !name ||
    /^(?:年|年度|年份)$|编号|编码|代码|账号|电话|手机|邮编|序号|\b(?:id|year|code|phone)\b/i.test(
      name
    )
  )
    return 0;
  if (/[%％]/.test(name))
    return Math.abs(value) <= 1 || /\/\$?[A-Z]+\$?\d+\)?$/i.test(formula) ? 10 : 0;
  if (Number.isInteger(value)) return 3;
  return Math.abs(value * 100 - Math.round(value * 100)) < 1e-8 ? 4 : 0;
}

export function draftLayout(
  cells: Cell[],
  calculated: Map<string, CalculatedCell>,
  fixed: Map<number, number>,
  inTable: (cell: Cell) => boolean
) {
  const rows = new Map<number, Cell[]>();
  for (const cell of cells) {
    if (!cell.value && !cell.formula) continue;
    const row = rows.get(cell.row) ?? [];
    row.push(cell);
    rows.set(cell.row, row);
  }
  const first = rows.get(1);
  const title =
    first?.length === 1 && first[0]!.column === 1 && textCell(first[0]!) ? first[0] : undefined;
  const records = [...rows.values()];
  const candidate = records.find((row) => row.length > 1);
  const labels = candidate && candidate[0]!.row <= 4 && candidate.every(textCell) ? candidate : [];
  const header = labels[0]?.row ?? 0;
  const last = records.findLastIndex((row) => row.length > 1);
  const lastRow = records[last]?.[0]?.row ?? 0;
  const tail = records.slice(last + 1);
  const notes =
    header &&
    lastRow > header &&
    (tail[0]?.[0]?.row ?? 0) > lastRow + 1 &&
    tail.every(([cell]) => cell?.column === 1 && textCell(cell))
      ? tail
      : [];
  const noteStart = notes[0]?.[0]?.row ?? Infinity;
  const names = new Map(labels.map((cell) => [cell.column, cell.value.trim()]));
  const widths = new Map<number, number>();
  const heights = new Map<number, number>();
  const formats = new Map<string, number>();
  const blanks = new Map<number, number>();
  const numbers = new Map<number | string, number>();
  const units = /[（(][^()（）]{1,8}[）)]$/;
  // A comparison may put the unit on the row, mixing counts and currency in one column.
  const numberGroup = (cell: Cell, row: Cell[]) =>
    cell.column > 1 &&
    row[0]!.column === 1 &&
    textCell(row[0]!) &&
    units.test(row[0]!.value.trim()) &&
    !units.test(names.get(cell.column) ?? '')
      ? `row-${cell.row}`
      : cell.column;
  const ratios = new Set<string>();
  const numericCounts = new Map<number, number>();
  const sizes = new Map<Cell, number[]>();
  for (const row of rows.values()) {
    for (const cell of row) {
      const { column } = cell;
      const display = calculated.get(cell.cell) ?? cell;
      const numeric = display.type === 'n';
      const lines = display.value.split(/\r?\n/).map(lengthUnits);
      sizes.set(cell, lines);
      if (cell.row >= noteStart) continue;
      if (cell === title && candidate) {
        widths.set(
          column,
          fixed.get(column) ??
            Math.min(28, Math.max(18, Math.ceil(lengthUnits(cell.value) * 1.5 + 2)))
        );
        continue;
      }
      const padding = numeric ? 7 : 6;
      let width = widths.get(column) ?? (column === 1 ? 18 : 14);
      for (const line of lines) width = Math.max(width, Math.min(48, Math.ceil(line + padding)));
      widths.set(column, fixed.get(column) ?? width);
      if (!numeric) continue;
      numericCounts.set(column, (numericCounts.get(column) ?? 0) + 1);
      if (
        column > 1 &&
        /[%％]|占比|率$/.test(row[0]!.value.trim()) &&
        /\/\$?[A-Z]+\$?\d+\)?$/i.test(cell.formula)
      ) {
        ratios.add(cell.cell);
        continue;
      }
      const format = numberFormat(names.get(column) ?? '', Number(display.value), cell.formula);
      const group = numberGroup(cell, row);
      const previous = numbers.get(group);
      if (previous === undefined || previous === format) numbers.set(group, format);
      else numbers.set(group, previous && format && previous !== 10 && format !== 10 ? 4 : 0);
    }
  }
  const printWidth = [...widths.values()].reduce((sum, width) => sum + width, 0);
  for (const [index, row] of rows) {
    const result =
      index === lastRow &&
      row.some(
        (cell) =>
          cell.formula &&
          calculated.get(cell.cell)?.type === 'str' &&
          numericCounts.has(cell.column)
      );
    const total =
      result ||
      /^(?:合计|总计|小计|汇总|grand total|subtotal|total)\s*[：:]?$/i.test(row[0]!.value.trim());
    const band = bands[total ? 2 : (index - header - 1) % 2 === 1 ? 1 : 0]!;
    if (header && index > header && index < noteStart) blanks.set(index, band.text);
    let height = index === header ? 29 : total ? 27 : 23;
    for (const cell of row) {
      const { column, style } = cell;
      const numeric = (calculated.get(cell.cell) ?? cell).type === 'n';
      const lines = sizes.get(cell)!;
      const fullLine = index >= noteStart && lines.length === 1 && lines[0]! <= printWidth - 3;
      if (cell === title) height = 36;
      else if (fullLine) height = 23;
      else if (!numeric) {
        const available = Math.max(1, (widths.get(column) ?? 16) - 4);
        const count = lines.reduce((n, width) => n + Math.max(1, Math.ceil(width / available)), 0);
        if (count > 1) height = Math.max(height, Math.min(409, count * 17 + 9));
      }
      // Named styles and explicit cell formatting sit outside the automatic style range.
      if (style && (style < titleStyle || style >= styles.length)) continue;
      const numberId = ratios.has(cell.cell) ? 10 : (numbers.get(numberGroup(cell, row)) ?? 0);
      let next = band.text;
      if (inTable(cell)) next = numeric ? (tableNumbers.get(numberId) ?? 0) : 0;
      else if (cell === title) next = titleStyle;
      else if (index === noteStart && notes.length > 1 && lines[0]! <= 24) next = noteHeading;
      else if (index >= noteStart) next = fullLine ? noteText : bands[0]!.text;
      else if (index === header) next = heading;
      else if (numeric) next = band.numbers[cell.formula ? 1 : 0]!.get(numberId)!;
      else if (
        index > header &&
        numericCounts.has(column) &&
        lines.length === 1 &&
        lines[0]! < (widths.get(column) ?? 16) - 4 &&
        (numericCounts.get(column) ?? 0) * 2 >= lastRow - header
      )
        next = band.numbers[1]!.get(0)!;
      if (style !== next) formats.set(cell.cell, next);
    }
    heights.set(index, height);
  }
  const freeze = labels.some((cell) => cell.style === heading) ? 0 : header;
  return { widths, heights, formats, freeze, blanks, names, printWidth };
}
