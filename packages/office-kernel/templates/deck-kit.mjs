/** DrawingML building blocks for the shipped presentation templates. Canvas is 960 × 540 pt. */
export const emu = (pt) => Math.round(pt * 12700);
export const esc = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

export const NO_FILL = '<a:noFill/>';
const NO_LINE = '<a:ln><a:noFill/></a:ln>';
const ALIGN = { left: 'l', center: 'ctr', right: 'r' };
/** Line pitch of every paragraph the kit writes, in percent of the font size. */
const LEADING = 115;
/** The kernel's capacity estimate keeps this much vertical padding in a text box. */
const PADDING = 18;

/** A box height the kernel reads as `count` whole lines of `size` points at a line pitch of
 * `leading` percent. Shorter boxes report no capacity, which also turns off the overflow
 * guard for the box. */
export const lines = (size, count = 1, leading = LEADING) =>
  Math.ceil((count * size * 1.24 * leading) / 100) + PADDING;

const color = (hex, alpha) =>
  `<a:srgbClr val="${hex}">${alpha === undefined ? '' : `<a:alpha val="${Math.round(alpha * 100000)}"/>`}</a:srgbClr>`;
export const solid = (hex, alpha) => `<a:solidFill>${color(hex, alpha)}</a:solidFill>`;

/** One XML part: a slide or a layout. Ids only have to be unique inside a part. */
export class Part {
  #id;
  #items = [];
  constructor(firstId = 1) {
    this.#id = firstId;
  }
  add(xml) {
    this.#items.push(xml);
  }
  get xml() {
    return this.#items.join('');
  }
  next() {
    return ++this.#id;
  }
}

const style = (spec) =>
  `<a:rPr lang="zh-CN" sz="${Math.round(spec.size * 100)}" b="${spec.bold ? 1 : 0}" i="${
    spec.italic ? 1 : 0
  }"${spec.spc === undefined ? '' : ` spc="${Math.round(spec.spc * 100)}"`}>${solid(
    spec.color,
    spec.alpha
  )}<a:latin typeface="${esc(spec.latin)}"/><a:ea typeface="${esc(spec.ea)}"/><a:cs typeface="${esc(
    spec.latin
  )}"/></a:rPr>`;
const run = (content, spec) => `<a:r>${style(spec)}<a:t>${esc(content)}</a:t></a:r>`;
/** A field keeps its last text; PowerPoint, WPS and the page renderer replace it per slide. */
const field = (spec) =>
  `<a:fld id="{5C1A9B3E-6D24-4F8A-9E21-${String(spec.id).padStart(12, '0')}}" type="${spec.field}">${style(
    spec
  )}<a:t>${esc(spec.text)}</a:t></a:fld>`;

/** A paragraph is a string, a list of run specs, or a spec with `runs` and its own styling. */
function paragraph(item, base, part) {
  const spec = Array.isArray(item) || typeof item === 'string' ? { runs: item } : item;
  const style = { ...base, ...spec };
  const spacing = [
    style.line === undefined
      ? ''
      : `<a:lnSpc><a:spcPct val="${Math.round(style.line * 1000)}"/></a:lnSpc>`,
    style.before ? `<a:spcBef><a:spcPts val="${Math.round(style.before * 100)}"/></a:spcBef>` : '',
    style.after ? `<a:spcAft><a:spcPts val="${Math.round(style.after * 100)}"/></a:spcAft>` : ''
  ].join('');
  const runs = typeof spec.runs === 'string' ? [spec.runs] : spec.runs;
  return `<a:p>${
    spacing || style.align
      ? `<a:pPr${style.align ? ` algn="${ALIGN[style.align]}"` : ''}>${spacing}</a:pPr>`
      : ''
  }${runs
    .map((piece) =>
      typeof piece === 'string'
        ? run(piece, style)
        : piece.field
          ? field({ ...style, ...piece, id: part.next() })
          : run(piece.text, { ...style, ...piece })
    )
    .join('')}</a:p>`;
}

const body = (options, part) =>
  options.text?.length
    ? `<p:txBody><a:bodyPr wrap="${options.wrap ?? 'square'}" lIns="${emu(
        options.inset?.l ?? 0
      )}" tIns="${emu(options.inset?.t ?? 0)}" rIns="${emu(
        options.inset?.r ?? 0
      )}" bIns="${emu(options.inset?.b ?? 0)}" anchor="${
        options.anchor ?? 'ctr'
      }"><a:noAutofit/></a:bodyPr><a:lstStyle/>${options.text
        .map((item) => paragraph(item, { line: LEADING, ...options.type }, part))
        .join('')}</p:txBody>`
    : '';

const outline = (line) =>
  line
    ? `<a:ln w="${emu(line.width ?? 1)}" cap="${line.cap ?? 'flat'}">${
        line.fill ?? solid(line.color ?? 'FFFFFF', line.alpha)
      }<a:round/>${line.dash ? `<a:prstDash val="${line.dash}"/>` : ''}${
        line.start ? `<a:headEnd type="${line.start}" w="med" len="med"/>` : ''
      }${line.end ? `<a:tailEnd type="${line.end}" w="med" len="med"/>` : ''}</a:ln>`
    : NO_LINE;

const effect = (options) =>
  options.shadow
    ? `<a:effectLst><a:outerShdw blurRad="${emu(options.shadow.blur ?? 16)}" dist="${emu(
        options.shadow.dist ?? 5
      )}" dir="${options.shadow.dir ?? 5400000}" algn="ctr" rotWithShape="0">${color(
        options.shadow.color ?? '1D2A4A',
        options.shadow.alpha ?? 0.1
      )}</a:outerShdw></a:effectLst>`
    : options.soft
      ? `<a:effectLst><a:softEdge rad="${emu(options.soft)}"/></a:effectLst>`
      : '';

/**
 * A shape. `fill` and `line.fill` take the fill helpers; `path` is custom geometry drawn
 * in a box of `w × h` points, open when it should only be stroked; `text` lists paragraphs.
 * `ph` marks a title or body placeholder, `type` is the default paragraph style.
 */
function shapeMarkup(options, part) {
  const { x, y, w, h } = options;
  if (typeof options.inset === 'number')
    options = {
      ...options,
      inset: { l: options.inset, r: options.inset, t: options.inset, b: options.inset }
    };
  const transform = `${options.rot ? ` rot="${Math.round(options.rot * 60000)}"` : ''}${
    options.flipH ? ' flipH="1"' : ''
  }${options.flipV ? ' flipV="1"' : ''}`;
  const geometry = options.path
    ? `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/><a:pathLst><a:path w="${emu(
        w
      )}" h="${emu(h)}"${options.open ? ' fill="none" stroke="1"' : ''}>${options.path}</a:path></a:pathLst></a:custGeom>`
    : `<a:prstGeom prst="${options.prst ?? 'rect'}"><a:avLst>${(options.adj ?? [])
        .map(([key, val]) => `<a:gd name="${key}" fmla="val ${val}"/>`)
        .join('')}</a:avLst></a:prstGeom>`;
  const placeholder = options.ph
    ? `<p:ph type="${options.ph}"${options.idx === undefined ? '' : ` idx="${options.idx}"`}/>`
    : '';
  return `<p:sp><p:nvSpPr><p:cNvPr id="${part.next()}" name="${esc(options.name ?? '形状')}"/><p:cNvSpPr${
    options.text?.length && !options.ph ? ' txBox="1"' : ''
  }/><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm${transform}><a:off x="${emu(x)}" y="${emu(
    y
  )}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm>${geometry}${options.fill ?? NO_FILL}${outline(
    options.line
  )}${effect(options)}</p:spPr>${body(options, part)}</p:sp>`;
}

/** Adds a shape to the part and returns its markup.
 * `fill` and `line.fill` take the fill helpers; `path` is custom geometry drawn
 * in a box of `w × h` points, open when it should only be stroked; `text` lists paragraphs.
 * `ph` marks a title or body placeholder, `type` is the default paragraph style.
 */
export function shape(part, options) {
  const xml = shapeMarkup(options, part);
  part.add(xml);
  return xml;
}

/** A borderless text box. */
export function text(part, options) {
  return shape(part, { ...options, prst: 'rect', fill: NO_FILL, line: null });
}

/** A layout placeholder: what a new slide on this layout starts with. A title has no
 * index; bodies are numbered from 1 in the order they should receive text. */
export function placeholder(part, { type, idx, x, y, w, h, size, align }) {
  const xml = `<p:sp><p:nvSpPr><p:cNvPr id="${part.next()}" name="${
    type === 'title' ? 'Title' : `Body ${idx ?? 1}`
  }"/><p:cNvSpPr/><p:nvPr><p:ph type="${type}"${
    type === 'title' ? '' : ` idx="${idx ?? 1}"`
  }/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(x)}" y="${emu(
    y
  )}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square"${
    align ? ` anchor="${ALIGN[align]}"` : ''
  }/><a:lstStyle/><a:p>${
    align ? `<a:pPr algn="${ALIGN[align]}"/>` : ''
  }<a:endParaRPr lang="zh-CN" sz="${Math.round(size * 100)}"/></a:p></p:txBody></p:sp>`;
  part.add(xml);
  return xml;
}

/** A straight line between two points. */
function connectorMarkup({ x1, y1, x2, y2, ...line }, part) {
  const transform = `${x2 < x1 ? ' flipH="1"' : ''}${y2 < y1 ? ' flipV="1"' : ''}`;
  return `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${part.next()}" name="${esc(line.name ?? '线条')}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm${transform}><a:off x="${emu(
    Math.min(x1, x2)
  )}" y="${emu(Math.min(y1, y2))}"/><a:ext cx="${emu(Math.abs(x2 - x1))}" cy="${emu(
    Math.abs(y2 - y1)
  )}"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom>${NO_FILL}${outline({
    cap: 'rnd',
    ...line
  })}</p:spPr></p:cxnSp>`;
}

/** A straight line between two points. */
export function connector(part, ends) {
  const xml = connectorMarkup(ends, part);
  part.add(xml);
  return xml;
}

const EDGES = ['L', 'R', 'T', 'B'];
/** One table cell: a string, or `{ text, bold, color, fill, align, size, span }`. Lines in
 * `text` become paragraphs. An empty cell keeps a run, so typing into it uses the cell's type. */
function cellMarkup(value, base, line, part) {
  const spec = { ...base, ...(typeof value === 'object' && value ? value : { text: value }) };
  const paragraphs = [spec.text ?? ''].flat().flatMap((item) => String(item).split('\n'));
  const pen = `<a:solidFill><a:srgbClr val="${line.color}"/></a:solidFill>`;
  const borders = EDGES.map((edge) =>
    line.edges.includes(edge)
      ? `<a:ln${edge} w="${emu(line.width)}" cap="flat" cmpd="sng" algn="ctr">${pen}<a:prstDash val="solid"/></a:ln${edge}>`
      : `<a:ln${edge} w="0">${NO_FILL}</a:ln${edge}>`
  ).join('');
  const inset = spec.inset ?? [7, 6, 4, 4];
  return `<a:tc${spec.span ? ` gridSpan="${spec.span}"` : ''}${spec.merged ? ' hMerge="1"' : ''}><a:txBody><a:bodyPr/><a:lstStyle/>${paragraphs
    .map((runs) => paragraph({ runs, align: spec.align, line: spec.leading ?? 118 }, spec, part))
    .join(
      ''
    )}</a:txBody><a:tcPr marL="${emu(inset[0])}" marR="${emu(inset[1])}" marT="${emu(inset[2])}" marB="${emu(inset[3])}" anchor="${spec.anchor ?? 'ctr'}">${borders}${
    spec.fill ? solid(spec.fill) : NO_FILL
  }</a:tcPr></a:tc>`;
}

/**
 * Native table. `head` styles the first row and is left out for a label/value table;
 * `columns` holds one style per column on top of `cells`. `line.edges` names the cell
 * edges that are ruled: all four for a grid, top and bottom for an open table. `total`
 * marks the last row as the total, which stays last when the table is refilled.
 */
export function table(
  part,
  { name, x, y, widths, heights, rows, head, cells, columns = [], line, total }
) {
  const rule = { width: 0.75, edges: 'LRTB', ...line };
  const heightOf = (index) => [heights].flat()[index] ?? [heights].flat().at(-1);
  const sum = (values) => values.reduce((all, item) => all + item, 0);
  const body = rows
    .map((row, index) => {
      const heading = head && index === 0;
      return `<a:tr h="${emu(heightOf(index))}">${row
        .map((value, column) =>
          cellMarkup(
            value,
            heading
              ? {
                  ...head,
                  align: head.align ?? columns[column]?.align,
                  inset: head.inset && [
                    columns[column]?.inset?.[0] ?? head.inset[0],
                    ...head.inset.slice(1)
                  ]
                }
              : { ...cells, ...columns[column] },
            rule,
            part
          )
        )
        .join('')}</a:tr>`;
    })
    .join('');
  part.add(
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${part.next()}" name="${esc(name)}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(
      x
    )}" y="${emu(y)}"/><a:ext cx="${emu(sum(widths))}" cy="${emu(
      sum(rows.map((_row, index) => heightOf(index)))
    )}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr${
      head ? ' firstRow="1"' : ''
    }${total ? ' lastRow="1"' : ''}/><a:tblGrid>${widths.map((item) => `<a:gridCol w="${emu(item)}"/>`).join('')}</a:tblGrid>${body}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  );
}

/** A blank form: the header, one row of prompts, then empty rows to type into. `given` holds
 * the leading cells most users keep, one list per row. A leading 序号 column is numbered. */
export const formRows = (header, prompts, count, given = []) => [
  header,
  ...Array.from({ length: count }, (_, row) =>
    prompts.map((prompt, column) => {
      if (given[row]?.[column] !== undefined) return given[row][column];
      if (column === 0 && header[0] === '序号') return String(row + 1);
      return row === 0 && prompt ? `[${prompt}]` : '';
    })
  )
];

/** The page number, as the placeholder PowerPoint and WPS update on their own. */
export function pageNumber(part, { x, y, w, h, align = 'right', ...type }) {
  shape(part, {
    name: '页码',
    ph: 'sldNum',
    x,
    y,
    w,
    h,
    text: [{ runs: [{ field: 'slidenum', text: '‹#›' }], align }],
    type
  });
}
