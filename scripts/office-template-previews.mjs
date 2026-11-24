/* global document, Image */
// Page images for the template gallery, produced from the shipped template files.
// Presentations use the product's own renderer. Word and spreadsheet templates are
// laid out as printed pages in headless Chromium from their declared styles.
//
//   node scripts/office-template-previews.mjs                 rewrite the gallery images
//   node scripts/office-template-previews.mjs --check         fail when an image is stale
//   node scripts/office-template-previews.mjs --only weekly.pptx,notice.docx
//
// Requires the Office kernel and service builds (npm run build:server).
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
};
const checking = args.includes('--check');
const only = (option('--only', '') ?? '').split(',').filter(Boolean);
const here = dirname(fileURLToPath(import.meta.url));
const office = join(here, '../packages/plugins/src/modules/office');
const templates = option('--templates', join(office, 'kernel/templates'));
const output = option('--out', join(office, 'client/assets/template-thumbnails'));
const dump = option('--dump', '');

const kernel = await import(
  new URL('../packages/plugins/src/modules/office/kernel/dist/index.js', import.meta.url)
);
const { createNodeHost } = await import(
  new URL('../packages/plugins/src/modules/office/kernel/dist/node-host.js', import.meta.url)
);
const { ComputeHost } = await import(
  new URL('../packages/plugins/src/modules/office/service/dist/index.js', import.meta.url)
);
const { chromium } = createRequire(import.meta.url)('playwright');
const { parseZip, readPartBytes, parseXml, directChildren } = kernel;
const host = createNodeHost();

const PT = 96 / 72; // CSS pixels per point
const A4 = [11906, 16838]; // twips
const IMAGE = {
  pptx: { pixels: [1120, 630], type: 'jpg' },
  docx: { paper: A4, pixels: [1026, 1450], type: 'webp' },
  xlsx: { paper: [A4[1], A4[0]], pixels: [1450, 1026], type: 'webp' }
};
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NUMBER_FORMATS = { 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%' };
const FONT_EQUIVALENTS = {
  仿宋: ['FangSong', 'STFangsong'],
  楷体: ['KaiTi', 'STKaiti'],
  黑体: ['SimHei', 'STHeiti'],
  宋体: ['SimSun', 'Songti SC', 'STSong'],
  方正小标宋简体: ['Songti SC', 'STSong']
};

// Both helpers accept an XML element or a merged set of property elements.
const children = (element, name, ns = WORD) =>
  !element
    ? []
    : element instanceof Map
      ? element.has(name)
        ? [element.get(name)]
        : []
      : directChildren(element, ns, name);
const child = (element, name, ns) => children(element, name, ns)[0];
const elements = (node) =>
  node instanceof Map
    ? [...node.values()]
    : node
      ? node.children.filter((item) => item.kind === 'element')
      : [];
const text = (node) =>
  node
    ? node.children
        .filter((item) => item.kind === 'text')
        .map((item) => item.text)
        .join('')
    : '';
const value = (element, name = 'val') =>
  element?.attrs.find((item) => item.localName === name)?.value;
const isOn = (properties, name) =>
  properties.has(name) && !['0', 'false', 'off'].includes(value(properties.get(name)));
const twips = (number) => Number(number) / 20;
const color = (hex) => (/^[0-9A-Fa-f]{6}$/.test(hex ?? '') ? `#${hex.toUpperCase()}` : undefined);
const escapeHtml = (string) =>
  string.replace(
    /[&<>"]/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]
  );
const alignment = (word) =>
  ({ both: 'justify', distribute: 'justify', center: 'center', right: 'right', end: 'right' })[
    word
  ] ?? 'left';
const fontFamily = (name) =>
  [name, ...(FONT_EQUIVALENTS[name] ?? [])].map((font) => `'${font}'`).join(',');
const verticalAlign = (word) => ({ center: 'middle', bottom: 'bottom', top: 'top' })[word] ?? 'top';

/** Property elements keyed by name; a later part replaces an earlier one. */
function merge(parts) {
  const merged = new Map();
  for (const part of parts)
    for (const [name, property] of part instanceof Map
      ? part
      : elements(part).map((item) => [item.localName, item]))
      merged.set(name, property);
  return merged;
}
function ancestry(catalog, id) {
  const list = [];
  let entry = catalog.get(id);
  for (let guard = 0; entry && guard < 16; guard++) {
    list.unshift(entry);
    entry = catalog.get(entry.basedOn);
  }
  return list;
}
function unpack(bytes) {
  const parts = new Map();
  for (const entry of parseZip(bytes).entries) parts.set(entry.name, readPartBytes(entry, host));
  return (name) => (parts.has(name) ? parseXml(parts.get(name)) : undefined);
}
function chinese(number) {
  const digits = '零一二三四五六七八九';
  if (number < 10) return digits[number];
  if (number < 20) return `十${number % 10 ? digits[number % 10] : ''}`;
  return `${digits[Math.floor(number / 10)]}十${number % 10 ? digits[number % 10] : ''}`;
}
function printed(number, format) {
  if (format === 'chineseCounting' || format === 'chineseCountingThousand') return chinese(number);
  if (format === 'lowerLetter' || format === 'upperLetter')
    return String.fromCharCode((format === 'upperLetter' ? 64 : 96) + number);
  if (format === 'bullet') return '•';
  return String(number);
}
function formatNumber(number, code) {
  const decimals = (code.match(/0\.(0+)/)?.[1] ?? '').length;
  const percent = code.includes('%');
  const shown = new Intl.NumberFormat('en-US', {
    useGrouping: code.includes(','),
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  }).format(percent ? number * 100 : number);
  return percent ? `${shown}%` : shown;
}

/** Word: one flow column of blocks plus the section's page and footer facts. */
function wordModel(bytes) {
  const part = unpack(bytes);
  const styles = part('word/styles.xml');
  const paragraphStyles = new Map();
  const tableStyles = new Map();
  for (const style of elements(styles).filter((node) => node.localName === 'style')) {
    const entry = {
      basedOn: value(child(style, 'basedOn')),
      pPr: child(style, 'pPr'),
      rPr: child(style, 'rPr'),
      tblPr: child(style, 'tblPr'),
      firstRow: children(style, 'tblStylePr').find((node) => value(node, 'type') === 'firstRow')
    };
    (value(style, 'type') === 'table' ? tableStyles : paragraphStyles).set(
      value(style, 'styleId'),
      entry
    );
  }
  const documentRun = child(child(child(styles, 'docDefaults'), 'rPrDefault'), 'rPr');
  const numbering = part('word/numbering.xml');
  const levels = new Map(
    children(numbering, 'abstractNum').map((abstract) => [
      value(abstract, 'abstractNumId'),
      new Map(children(abstract, 'lvl').map((level) => [value(level, 'ilvl'), level]))
    ])
  );
  const lists = new Map(
    children(numbering, 'num').map((number) => [
      value(number, 'numId'),
      value(child(number, 'abstractNumId'))
    ])
  );
  const counters = new Map();

  const runStyle = (properties, emphasis) => {
    const fonts = properties.get('rFonts');
    const families = [
      ...new Set([value(fonts, 'ascii'), value(fonts, 'eastAsia')].filter(Boolean).map(fontFamily))
    ];
    const ink = color(value(properties.get('color'))) ?? emphasis.color;
    return [
      families.length && `font-family:${families.join(',')},sans-serif`,
      properties.has('sz') && `font-size:${Number(value(properties.get('sz'))) / 2}pt`,
      (isOn(properties, 'b') || emphasis.bold) && 'font-weight:700',
      ink && `color:${ink}`,
      isOn(properties, 'i') && 'font-style:italic'
    ]
      .filter(Boolean)
      .join(';');
  };
  const paragraph = (element, emphasis = {}) => {
    const own = child(element, 'pPr');
    const inherited = ancestry(paragraphStyles, value(child(own, 'pStyle')) ?? 'Normal');
    const properties = merge([undefined, ...inherited.map((entry) => entry.pPr), own]);
    const base = merge([documentRun, ...inherited.map((entry) => entry.rPr)]);
    const list = child(properties.get('numPr'), 'numId');
    const level = list
      ? levels
          .get(lists.get(value(list)))
          ?.get(value(child(child(properties.get('numPr'), 'ilvl'))) ?? '0')
      : undefined;
    const indent = properties.get('ind') ?? child(child(level, 'pPr'), 'ind');
    const left = twips(value(indent, 'left') ?? 0);
    const hang = twips(value(indent, 'hanging') ?? 0);
    let label = '';
    if (list && level) {
      const key = `${value(list)}:${value(level, 'ilvl')}`;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      const shown = value(child(level, 'lvlText')).replace(/%(\d)/g, (_match, index) =>
        Number(index) === Number(value(level, 'ilvl')) + 1
          ? printed(counters.get(key), value(child(level, 'numFmt')))
          : ''
      );
      label =
        value(child(level, 'suff')) === 'nothing' || !hang
          ? escapeHtml(shown)
          : `<span class="mark" style="width:${hang}pt">${escapeHtml(shown)}</span>`;
    }
    const runs = [];
    for (const node of elements(element)) {
      if (node.localName !== 'r') continue;
      const content = elements(node)
        .map((piece) =>
          piece.localName === 't'
            ? text(piece)
            : piece.localName === 'br'
              ? '\n'
              : piece.localName === 'tab'
                ? '\t'
                : ''
        )
        .join('');
      if (content)
        runs.push({ style: runStyle(merge([base, child(node, 'rPr')]), emphasis), content });
    }
    const render = (list_) =>
      list_
        .map(
          (run) =>
            `<span style="${run.style}">${escapeHtml(run.content.replaceAll('\t', '')).replaceAll('\n', '<br>')}</span>`
        )
        .join('');
    const spacing = properties.get('spacing');
    // An automatic line height is a multiple; a fixed one is a length on the grid.
    const snap = (points) => (grid && points > 0 ? Math.ceil(points / grid) * grid : points);
    const automatic = value(spacing, 'lineRule') === 'auto';
    const line = automatic
      ? Number(value(spacing, 'line') ?? 0) / 240
      : snap(twips(value(spacing, 'line') ?? 0));
    const rule = child(properties.get('pBdr'), 'bottom');
    const css = [
      `margin:${snap(twips(value(spacing, 'before') ?? 0))}pt 0 ${snap(twips(value(spacing, 'after') ?? 0))}pt`,
      line > 0 && `line-height:${automatic ? line : `${line}pt`}`,
      indent &&
        `padding-left:${left + hang}pt;padding-right:${twips(value(indent, 'right') ?? 0)}pt;text-indent:${
          value(indent, 'firstLine')
            ? `${twips(value(indent, 'firstLine'))}pt`
            : hang
              ? `-${hang}pt`
              : '0'
        }`,
      properties.has('jc') && `text-align:${alignment(value(properties.get('jc')))}`,
      rule &&
        `border-bottom:${Number(value(rule, 'sz') ?? 4) / 8}pt solid ${color(value(rule, 'color')) ?? '#000'};padding-bottom:${twips(value(rule, 'space') ?? 0)}pt`
    ]
      .filter(Boolean)
      .join(';');
    const flags = `${properties.has('keepNext') ? ' data-keep="next"' : ''}${
      properties.has('pageBreakBefore') ? ' data-break="page"' : ''
    }`;
    // One tab against a right tab stop divides the line into a left and a right part.
    const tab = runs.findIndex((run) => run.content.includes('\t'));
    const split =
      runs.filter((run) => run.content.includes('\t')).length === 1 &&
      children(properties.get('tabs'), 'tab').some((stop) => value(stop) === 'right')
        ? tab
        : -1;
    if (split < 0)
      return `<div class="blk"${flags} style="${css};white-space:pre-wrap">${label}${render(runs)}</div>`;
    const head = runs[tab];
    const at = head.content.indexOf('\t');
    const side = (content) => `<span style="${head.style}">${escapeHtml(content)}</span>`;
    return `<div class="blk"${flags} style="${css};display:flex;justify-content:space-between"><span>${label}${render(runs.slice(0, tab))}${side(head.content.slice(0, at))}</span><span>${side(head.content.slice(at + 1))}${render(runs.slice(tab + 1))}</span></div>`;
  };
  const border = (side) =>
    !side || ['nil', 'none'].includes(value(side))
      ? 'none'
      : `${Number(value(side, 'sz') ?? 4) / 8}pt solid ${color(value(side, 'color')) ?? '#000'}`;
  let tables = 0;
  const table = (element) => {
    const own = child(element, 'tblPr');
    const inherited = ancestry(tableStyles, value(child(own, 'tblStyle')));
    const properties = merge([...inherited.map((entry) => entry.tblPr), own]);
    const borders = child(properties, 'tblBorders');
    const cellMargins = child(properties, 'tblCellMar');
    const widths = children(child(element, 'tblGrid'), 'gridCol').map((column) =>
      twips(value(column, 'w'))
    );
    const heading = merge(inherited.map((entry) => entry.firstRow));
    const shade = value(child(child(heading, 'tcPr'), 'shd'), 'fill');
    const emphasis = {
      bold: isOn(heading, 'b'),
      color: color(value(child(heading, 'rPr'), 'color'))
    };
    const rows = children(element, 'tr').map((row, index, all) => {
      const head =
        index === 0 && elements(child(row, 'trPr')).some((node) => node.localName === 'tblHeader');
      const cells = children(row, 'tc')
        .map((cell, position) => {
          const properties_ = child(cell, 'tcPr');
          const fill = value(child(properties_, 'shd'), 'fill') ?? (head ? shade : undefined);
          const padding = ['top', 'left', 'bottom', 'right']
            .map((side) => `${twips(value(child(cellMargins, side), 'w') ?? 0)}pt`)
            .join(' ');
          return `<td style="width:${widths[position]}pt;padding:${padding};border:0;border-top:${
            index === 0 ? border(child(borders, 'top')) : 'none'
          };border-bottom:${border(
            index === all.length - 1 ? child(borders, 'bottom') : child(borders, 'insideH')
          )};border-left:${border(child(borders, 'left'))};border-right:${border(
            child(borders, 'right')
          )};vertical-align:${verticalAlign(
            value(child(properties_, 'vAlign'))
          )}${fill && fill !== 'auto' ? `;background:${color(fill)}` : ''}">${children(cell, 'p')
            .map((item) => paragraph(item, head ? emphasis : {}))
            .join('')}</td>`;
        })
        .join('');
      return `<table class="row" data-table="${tables}"${head ? ' data-head="1"' : ''} style="width:${widths.reduce((sum, item) => sum + item, 0)}pt"><colgroup>${widths
        .map((item) => `<col style="width:${item}pt">`)
        .join('')}</colgroup><tr>${cells}</tr></table>`;
    });
    const anchor = value(child(own, 'tblpPr'), 'tblpYSpec');
    tables += 1;
    return `<div class="tbl"${anchor ? ` data-anchor="${anchor}"` : ''}>${rows.join('')}</div>`;
  };
  const body = child(part('word/document.xml'), 'body');
  const section = [...elements(body)].reverse().find((node) => node.localName === 'sectPr');
  const gridLines = child(section, 'docGrid');
  // Paragraphs snap to the line grid when the section defines one.
  const grid = ['lines', 'linesAndChars'].includes(value(gridLines, 'type'))
    ? twips(value(gridLines, 'linePitch'))
    : 0;
  const blocks = elements(body)
    .filter((node) => node.localName === 'p' || node.localName === 'tbl')
    .map((node) => (node.localName === 'tbl' ? table(node) : paragraph(node)));
  const size = child(section, 'pgSz');
  const margins = child(section, 'pgMar');
  const relations = new Map(
    elements(part('word/_rels/document.xml.rels')).map((node) => [
      value(node, 'Id'),
      value(node, 'Target')
    ])
  );
  const footers = children(section, 'footerReference').map((reference) => {
    const line = child(part(`word/${relations.get(value(reference, 'id'))}`), 'p');
    const runs = children(line, 'r');
    let content = '';
    let field = '';
    for (const run of runs)
      for (const piece of elements(run)) {
        const mark = value(piece, 'fldCharType');
        if (piece.localName === 't' && !field) content += text(piece);
        else if (piece.localName === 'instrText')
          field = /PAGE/.test(text(piece)) ? 'page' : 'other';
        else if (piece.localName === 'fldChar' && mark === 'end') {
          content += field === 'page' ? '\f' : '';
          field = '';
        }
      }
    return {
      kind: value(reference, 'type'),
      style: runStyle(
        merge([
          documentRun,
          child(
            runs.find((run) => child(run, 'rPr')),
            'rPr'
          )
        ]),
        {}
      ),
      align: alignment(value(child(child(line, 'pPr'), 'jc'))),
      html: escapeHtml(content)
    };
  });
  return {
    kind: 'docx',
    blocks,
    paper: [Number(value(size, 'w')), Number(value(size, 'h'))],
    margin: {
      top: twips(value(margins, 'top')),
      right: twips(value(margins, 'right')),
      bottom: twips(value(margins, 'bottom')),
      left: twips(value(margins, 'left'))
    },
    footerGap: twips(value(margins, 'footer')),
    alternating: elements(part('word/settings.xml')).some(
      (node) => node.localName === 'evenAndOddHeaders'
    ),
    footers
  };
}

/** Spreadsheet: the first sheet as one landscape page. Formula cells show their cached value. */
function sheetModel(bytes) {
  const part = unpack(bytes);
  const styleSheet = part('xl/styles.xml');
  const list = (name) => children(styleSheet, name, SHEET).flatMap((node) => elements(node));
  const fonts = list('fonts');
  const fills = list('fills');
  const formats = list('cellXfs');
  const sheet = part('xl/worksheets/sheet1.xml');
  const strings = part('xl/sharedStrings.xml')
    ? elements(child(part('xl/sharedStrings.xml'), 'sst', SHEET)).map(text)
    : [];
  const merges = children(child(sheet, 'mergeCells', SHEET), 'mergeCell', SHEET).map((node) =>
    value(node, 'ref').split(':')
  );
  const column = (reference) => reference.replace(/[0-9]/g, '');
  const row = (reference) => Number(reference.replace(/\D/g, ''));
  const covered = (reference) =>
    merges.some(
      ([first, last]) =>
        last &&
        row(reference) === row(first) &&
        column(reference) > column(first) &&
        column(reference) <= column(last)
    );
  const widths = children(child(sheet, 'cols', SHEET), 'col', SHEET).flatMap((node) =>
    Array.from({ length: Number(value(node, 'max')) - Number(value(node, 'min')) + 1 }, () =>
      Math.round(Number(value(node, 'width')) * 7.9 + 5)
    )
  );
  const cellStyle = (id) => {
    const format = formats[Number(id ?? 0)];
    const face = fonts[Number(value(format, 'fontId') ?? 0)];
    const tint = value(
      child(
        child(fills[Number(value(format, 'fillId') ?? 0)], 'patternFill', SHEET),
        'fgColor',
        SHEET
      ),
      'rgb'
    );
    const align = child(format, 'alignment', SHEET);
    const ink = value(child(face, 'color', SHEET), 'rgb');
    return [
      `font-family:'${value(child(face, 'name', SHEET))}',sans-serif`,
      `font-size:${value(child(face, 'sz', SHEET))}pt`,
      elements(face).some((node) => node.localName === 'b') && 'font-weight:700',
      ink && `color:#${ink.slice(-6)}`,
      /^FF[0-9A-F]{6}$/i.test(tint ?? '') && `background:#${tint.slice(2)}`,
      `text-align:${value(align, 'horizontal') ?? 'left'}`,
      `vertical-align:${verticalAlign(value(align, 'vertical'))}`,
      `padding:1px 3px 1px ${4 + 9 * Number(value(align, 'indent') ?? 0)}px`
    ]
      .filter(Boolean)
      .join(';');
  };
  const rows = children(child(sheet, 'sheetData', SHEET), 'row', SHEET).map((line) => {
    const cells = children(line, 'c', SHEET).filter((cell) => !covered(value(cell, 'r')));
    return `<tr style="height:${value(line, 'ht') ?? 15}pt">${cells
      .map((cell) => {
        const reference = value(cell, 'r');
        const merge = merges.find(([first]) => first === reference);
        const cached = child(cell, 'v', SHEET);
        const inline = child(child(cell, 'is', SHEET), 't', SHEET);
        const code =
          NUMBER_FORMATS[Number(value(formats[Number(value(cell, 's') ?? 0)], 'numFmtId'))];
        const content = inline
          ? text(inline)
          : value(cell, 't') === 's'
            ? strings[Number(text(cached))]
            : child(cell, 'f', SHEET)
              ? ''
              : cached
                ? code
                  ? formatNumber(Number(text(cached)), code)
                  : text(cached)
                : '';
        const span = merge?.[1]
          ? column(merge[1]).charCodeAt(0) - column(reference).charCodeAt(0) + 1
          : 1;
        return `<td${span > 1 ? ` colspan="${span}"` : ''} style="${cellStyle(
          value(cell, 's')
        )}">${escapeHtml(String(content ?? ''))}</td>`;
      })
      .join('')}</tr>`;
  });
  const margins = child(sheet, 'pageMargins', SHEET);
  return {
    kind: 'xlsx',
    paper: IMAGE.xlsx.paper,
    margin: Object.fromEntries(
      ['top', 'right', 'bottom', 'left'].map((side) => [side, Number(value(margins, side)) * 72])
    ),
    html: `<table style="border-collapse:collapse;table-layout:fixed"><colgroup>${widths
      .map((item) => `<col style="width:${item}px">`)
      .join('')}</colgroup>${rows.join('')}</table>`
  };
}

const shell = (body) =>
  `<html lang="zh-CN"><head><meta charset="utf-8"><style>
    html,body{margin:0;background:#fff}
    .blk{white-space:pre-wrap}
    .blk:empty::before{content:'\u200B'}
    .row{border-spacing:0;table-layout:fixed}
    .mark{display:inline-block;vertical-align:top}
  </style></head><body>${body}</body></html>`;

/** Word pages in a browser: fixed-size sheets filled from one measured flow column. */
async function wordPages(browser, model) {
  const width = twips(model.paper[0]);
  const height = twips(model.paper[1]);
  const content = {
    width: (width - model.margin.left - model.margin.right) * PT,
    height: (height - model.margin.top - model.margin.bottom) * PT
  };
  const [imageWidth, imageHeight] = IMAGE.docx.pixels;
  const page = await browser.newPage({ viewport: { width: imageWidth, height: imageHeight } });
  const markup = shell(
    `<div id="source" style="position:absolute;left:-30000px;top:0;width:${content.width}px">${model.blocks.join('')}</div>`
  );
  if (dump) writeSync(join(dump, `${model.name}.html`), markup);
  await page.setContent(markup);
  const count = await page.evaluate(
    ({ model, content, width, height, imageWidth, imageHeight, PT }) => {
      const source = document.querySelector('#source');
      const items = [];
      const floats = [];
      const heads = new Map();
      for (const block of [...source.children]) {
        if (block.classList.contains('tbl') && !block.dataset.anchor) {
          [...block.children].forEach((element) => {
            const item = {
              element,
              table: element.dataset.table,
              head: element.dataset.head === '1',
              height: element.getBoundingClientRect().height
            };
            if (item.head) heads.set(item.table, item);
            items.push(item);
          });
        } else if (block.dataset.anchor)
          floats.push({ element: block, height: block.getBoundingClientRect().height });
        else
          items.push({
            element: block,
            keep: block.dataset.keep === 'next',
            break: block.dataset.break === 'page',
            height: block.getBoundingClientRect().height
          });
      }
      const groups = [];
      for (const [index, item] of items.entries()) {
        // A table head row stays with the first row under it.
        const keep = item.keep || (item.head && items[index + 1]?.table === item.table);
        if (groups.at(-1)?.keep) groups.at(-1).items.push(item);
        else groups.push({ items: [item] });
        groups.at(-1).keep = keep;
      }
      const pages = [];
      let used = 0;
      const start = () => {
        const sheet = document.createElement('div');
        sheet.className = 'sheet';
        sheet.style.cssText = `position:relative;width:${imageWidth}px;height:${imageHeight}px;overflow:hidden;background:#fff`;
        const paper = document.createElement('div');
        paper.style.cssText = `position:absolute;left:0;top:0;transform-origin:0 0;transform:scale(${imageWidth / (width * PT)});box-sizing:border-box;width:${width * PT}px;height:${height * PT}px;padding:${model.margin.top * PT}px ${model.margin.right * PT}px ${model.margin.bottom * PT}px ${model.margin.left * PT}px`;
        const flow = document.createElement('div');
        flow.style.cssText = `position:relative;height:${content.height}px`;
        paper.append(flow);
        sheet.append(paper);
        document.body.append(sheet);
        pages.push({ paper, flow, tables: new Set() });
        used = 0;
      };
      const place = (item, element = item.element) => {
        pages.at(-1).flow.append(element);
        if (item.table) pages.at(-1).tables.add(item.table);
        used += item.height;
      };
      start();
      for (const group of groups) {
        const first = group.items[0];
        const repeated =
          first.table && !first.head && heads.has(first.table) ? heads.get(first.table).height : 0;
        const needed = group.items.reduce((sum, item) => sum + item.height, 0) + repeated;
        if (used > 0 && (used + needed > content.height + 0.5 || first.break)) start();
        for (const item of group.items) {
          // A table that continues on a new page repeats its head row.
          if (
            item.table &&
            !item.head &&
            !pages.at(-1).tables.has(item.table) &&
            heads.has(item.table)
          )
            place(heads.get(item.table), heads.get(item.table).element.cloneNode(true));
          place(item);
        }
      }
      for (const item of floats) {
        if (used + item.height > content.height && used > 0) start();
        item.element.style.cssText += ';position:absolute;left:0;bottom:0;width:100%';
        pages.at(-1).flow.append(item.element);
      }
      for (const [index, entry] of pages.entries()) {
        const footer =
          model.footers.find(
            (item) => item.kind === (index % 2 && model.alternating ? 'even' : 'default')
          ) ?? model.footers[0];
        if (!footer) continue;
        const node = document.createElement('div');
        node.style.cssText = `position:absolute;left:${model.margin.left * PT}px;right:${model.margin.right * PT}px;bottom:${model.footerGap * PT}px;${footer.style};text-align:${footer.align}`;
        node.innerHTML = footer.html.replaceAll('\f', String(index + 1));
        entry.paper.append(node);
      }
      return pages.length;
    },
    { model, content, width, height, imageWidth, imageHeight, PT }
  );
  const images = [];
  for (const sheet of await page.$$('.sheet'))
    images.push(await toWebP(page, await sheet.screenshot({ type: 'png' })));
  await page.close();
  return { count, images };
}

async function sheetPage(browser, model) {
  const width = twips(model.paper[0]);
  const height = twips(model.paper[1]);
  const [imageWidth, imageHeight] = IMAGE.xlsx.pixels;
  const page = await browser.newPage({ viewport: { width: imageWidth, height: imageHeight } });
  await page.setContent(
    shell(
      `<div style="position:absolute;left:0;top:0;transform-origin:0 0;transform:scale(${imageWidth / (width * PT)});box-sizing:border-box;width:${width * PT}px;height:${height * PT}px;padding:${model.margin.top * PT}px ${model.margin.right * PT}px ${model.margin.bottom * PT}px ${model.margin.left * PT}px">${model.html}</div>`
    )
  );
  if (dump) writeSync(join(dump, `${model.name}.html`), await page.content());
  const png = await page.screenshot({
    type: 'png',
    clip: { x: 0, y: 0, width: imageWidth, height: imageHeight }
  });
  const image = await toWebP(page, png);
  await page.close();
  return { count: 1, images: [image] };
}

async function toWebP(page, png) {
  const data = await page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d').drawImage(image, 0, 0);
    return canvas.toDataURL('image/webp', 0.95).split(',')[1];
  }, png.toString('base64'));
  return Buffer.from(data, 'base64');
}

/** Presentation pages through the product's renderer, the same path as previewtemplate. */
async function presentationPages(browser, compute, bytes) {
  const inspected = await compute.run({ operation: 'inspect', format: 'pptx', content: bytes });
  const slides = inspected.metadata.slides;
  const [width, height] = IMAGE.pptx.pixels;
  const page = await browser.newPage({ viewport: { width, height } });
  const images = [];
  for (const slide of slides) {
    const rendered = await compute.run({
      operation: 'render',
      format: 'pptx',
      content: bytes,
      target: slide.slideId
    });
    await page.setContent(
      `<html><body style="margin:0"><img style="display:block;width:${width}px;height:${height}px" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(rendered.metadata.svg)}"></body></html>`
    );
    images.push(await page.screenshot({ type: 'jpeg', quality: 88 }));
  }
  await page.close();
  return { count: slides.length, images };
}

mkdirSync(output, { recursive: true });
const writeSync = (file, content) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};
const compute = new ComputeHost();
const browser = await chromium.launch({ headless: true });
let stale = 0;
try {
  const names = readdirSync(templates)
    .filter((name) => /\.(pptx|docx|xlsx)$/.test(name))
    .filter((name) => !only.length || only.includes(name))
    .sort();
  if (!names.length) throw new Error(`No templates found in ${templates}`);
  for (const name of names) {
    const bytes = new Uint8Array(readFileSync(join(templates, name)));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const kind = name.split('.').at(-1);
    const rendered =
      kind === 'pptx'
        ? await presentationPages(browser, compute, bytes)
        : kind === 'docx'
          ? await wordPages(browser, { ...wordModel(bytes), name })
          : await sheetPage(browser, { ...sheetModel(bytes), name });
    const extension = IMAGE[kind].type;
    const expected = [...rendered.images.keys()].map(
      (index) => `${name}.${digest}${index ? `.page-${index + 1}` : ''}.${extension}`
    );
    const existing = readdirSync(output).filter((file) => file.startsWith(`${name}.`));
    if (checking) {
      const missing = expected.filter((file) => !existing.includes(file));
      if (missing.length || existing.length !== expected.length) {
        stale += 1;
        console.log(
          `stale ${name}: ${missing.length ? `missing ${missing.join(', ')}` : 'extra images'}`
        );
      }
      continue;
    }
    for (const file of existing) rmSync(join(output, file));
    expected.forEach((file, index) => writeFileSync(join(output, file), rendered.images[index]));
    console.log(`${name}: ${rendered.count} page(s)`);
  }
} finally {
  await browser.close();
  await compute.dispose();
}
if (checking && stale) {
  console.log(
    `${stale} template(s) need regenerated previews: node scripts/office-template-previews.mjs`
  );
  process.exitCode = 1;
}
