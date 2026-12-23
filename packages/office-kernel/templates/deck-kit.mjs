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
/** Linear gradient. The angle runs clockwise from a left-to-right run, in degrees.
 * DrawingML keeps the direction on the `a:lin` child, after the stops. */
export const linear = (stops, angle = 0) =>
  `<a:gradFill rotWithShape="1"><a:gsLst>${stops
    .map(([at, hex, alpha]) => `<a:gs pos="${Math.round(at * 1000)}">${color(hex, alpha)}</a:gs>`)
    .join('')}</a:gsLst><a:lin ang="${Math.round(
    (((angle % 360) + 360) % 360) * 60000
  )}" scaled="0"/></a:gradFill>`;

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
  const placeholder = options.ph ? `<p:ph type="${options.ph}"/>` : '';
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

/** A filled wave along the bottom of a `w × h` box; the crest rises to `crest` at about a third.
 * Each `a:lnTo` carries one point: renderers read only the first. */
export const wave = (w, h, left, right, crest = 0) => {
  const at = (px, py) => `<a:pt x="${emu(px)}" y="${emu(py)}"/>`;
  return `<a:moveTo>${at(0, left)}</a:moveTo><a:cubicBezTo>${at(w * 0.34, crest)}${at(
    w * 0.64,
    h * 0.7
  )}${at(w, right)}</a:cubicBezTo><a:lnTo>${at(w, h)}</a:lnTo><a:lnTo>${at(
    0,
    h
  )}</a:lnTo><a:close/>`;
};

/**
 * Native table with a header row. A cell is a string or a pair of a main line and a small note.
 * `rowHeight` is one number or one per row.
 */
function tableMarkup(
  { name, x, y, widths, rows, rowHeight = 50, header, body: cells, line },
  part
) {
  const heights = [rowHeight].flat();
  const lines = (value, column, index) => {
    const [main, note] = [value].flat();
    const lead = index === 0 || column === 0;
    const style = index === 0 ? header : cells;
    return [
      { runs: main, size: style.size, bold: lead && style.bold, color: style.color, line: 108 },
      ...(note
        ? [{ runs: note, size: style.noteSize, color: style.noteColor, before: 3, line: 108 }]
        : [])
    ]
      .map((item) => paragraph(item, { latin: header.latin, ea: header.ea }, part))
      .join('');
  };
  const borders = (index) =>
    ['L', 'R', 'T', 'B']
      .map(
        (side) =>
          `<a:ln${side} w="${emu(line.width)}">${
            side === 'B' && index > 0 ? solid(line.color) : NO_FILL
          }</a:ln${side}>`
      )
      .join('');
  const data = rows
    .map(
      (row, index) =>
        `<a:tr h="${emu(heights[index] ?? heights.at(-1))}">${row
          .map(
            (value, column) =>
              `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${lines(value, column, index)}</a:txBody><a:tcPr marL="${emu(
                14
              )}" marR="${emu(10)}" marT="${emu(5)}" marB="${emu(5)}" anchor="ctr">${borders(index)}${solid(
                index === 0 ? header.fill : index % 2 === 1 ? cells.fill : cells.tint
              )}</a:tcPr></a:tc>`
          )
          .join('')}</a:tr>`
    )
    .join('');
  const total = (values) => values.reduce((sum, item) => sum + item, 0);
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${part.next()}" name="${esc(name)}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(
    x
  )}" y="${emu(y)}"/><a:ext cx="${emu(total(widths))}" cy="${emu(
    total(rows.map((_row, index) => heights[index] ?? heights.at(-1)))
  )}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>${widths
    .map((item) => `<a:gridCol w="${emu(item)}"/>`)
    .join('')}</a:tblGrid>${data}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

export function table(part, spec) {
  const xml = tableMarkup(spec, part);
  part.add(xml);
  return xml;
}
