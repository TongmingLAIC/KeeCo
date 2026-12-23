export const figureStyle = 'KeeCoTableNumber';
const titleSize = 19;

export function fitEditorialTitle(text: string, availableTwips: number) {
  if (text.length > 64 || /[\r\n]/.test(text)) return {};
  let units = 0;
  for (const char of text) units += char.charCodeAt(0) > 255 ? 1 : 0.62;
  const fit = Math.floor(availableTwips / (10 * (units + 0.8))) / 2;
  return fit >= 16 && fit < titleSize ? { fontSizePt: fit } : {};
}

// Only for fresh drafts. The article asset supplies page geometry, numbering and live page fields.
export function editorialStyles(namespace: string, numbered: boolean): string {
  const keep = '<w:keepNext/><w:keepLines/>';
  const noIndent = '<w:ind w:left="0" w:right="0" w:firstLine="0" w:firstLineChars="0"/>';
  const paragraph = (
    id: string,
    label: string,
    size: number,
    line: number,
    before: number,
    after: number,
    options: {
      bold?: boolean;
      keep?: boolean;
      sans?: boolean;
      color?: string;
      indent?: string;
      align?: string;
      outline?: number;
      numbering?: string;
    } = {}
  ) => {
    const latin = options.bold || options.sans ? 'Arial' : 'Times New Roman';
    const cjk = options.bold || options.sans ? '黑体' : '宋体';
    return (
      `<w:style w:type="paragraph" w:styleId="${id}"${id === 'Normal' ? ' w:default="1"' : ''}>` +
      `<w:name w:val="${label}"/>` +
      (id === 'Normal' ? '' : '<w:basedOn w:val="Normal"/>') +
      '<w:next w:val="Normal"/><w:qFormat/><w:pPr>' +
      (options.keep ? keep : '') +
      '<w:widowControl/>' +
      (options.numbering ?? '') +
      `<w:spacing w:before="${before * 20}" w:after="${after * 20}" w:line="${line * 20}" w:lineRule="atLeast"/>` +
      (options.indent ?? noIndent) +
      `<w:jc w:val="${options.align ?? 'left'}"/>` +
      (options.outline === undefined ? '' : `<w:outlineLvl w:val="${options.outline}"/>`) +
      `</w:pPr><w:rPr><w:rFonts w:ascii="${latin}" w:hAnsi="${latin}" w:eastAsia="${cjk}"/>` +
      (options.bold ? '<w:b/>' : '') +
      `<w:color w:val="${options.color ?? '000000'}"/>` +
      `<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/></w:rPr></w:style>`
    );
  };
  const heading = { bold: true, keep: true };
  const note = { color: '475868' };
  return (
    `<w:styles xmlns:w="${namespace}">` +
    paragraph('Normal', '正文', 12, 22, 3, 6) +
    paragraph('Title', '标题', titleSize, 27, 0, 8, heading) +
    paragraph('Subtitle', '署名与版本', 10.5, 16, 0, 10, { ...note, keep: true }) +
    paragraph('Lead', '导语', 12, 22, 0, 8, { sans: true }) +
    paragraph('Heading1', '1级标题', 15, 21, 14, 6, { ...heading, outline: 0 }) +
    paragraph('Heading2', '2级标题', 13, 19, 11, 5, { ...heading, outline: 1 }) +
    paragraph('Heading3', '3级标题', 12, 18, 9, 4, { ...heading, outline: 2 }) +
    paragraph('Quote', '引用', 11, 18, 6, 6, {
      ...note,
      indent: '<w:ind w:left="440" w:right="440"/>'
    }) +
    paragraph('Caption', '题注与来源', 10.5, 15, 5, 6, note) +
    paragraph('PageNumber', '页码', 10, 15, 0, 0, { ...note, sans: true, align: 'center' }) +
    (numbered
      ? paragraph('ListNumber', '编号列表', 12, 19, 0, 4, {
          numbering: '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>',
          indent: '<w:ind w:left="420" w:hanging="420"/>'
        })
      : '') +
    paragraph('TableHeader', '表头', 10.5, 15, 0, 0, heading) +
    paragraph('TableText', '表格正文', 10.5, 15, 0, 0) +
    paragraph(figureStyle, '表格数字', 10.5, 15, 0, 0, { align: 'right' }) +
    '<w:style w:type="table" w:styleId="ThemeTable"><w:name w:val="资料表"/>' +
    '<w:tblPr><w:tblBorders><w:bottom w:val="single" w:sz="6" w:color="A9B8C5"/>' +
    '<w:insideH w:val="single" w:sz="4" w:color="D4DDE3"/></w:tblBorders><w:tblCellMar>' +
    ['top', 'left', 'bottom', 'right']
      .map((side) => `<w:${side} w:w="120" w:type="dxa"/>`)
      .join('') +
    '</w:tblCellMar></w:tblPr><w:tblStylePr w:type="firstRow"><w:tcPr>' +
    '<w:shd w:val="clear" w:fill="E5EDF2"/></w:tcPr></w:tblStylePr></w:style></w:styles>'
  );
}

const amount =
  /^[+\-−]?[$¥￥€£]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[%％‰]|[万亿]?元|万|亿|个|人|次|件|单|家|天|小时|分钟)?$/u;

export const minimumCellWidth = (11 + 12) * 20;

function measure(text: string): number {
  let units = 0;
  let previous: boolean | undefined;
  for (const char of text) {
    const wide = char.charCodeAt(0) > 127;
    if (previous !== undefined && previous !== wide) units += 0.25;
    units += wide ? 1 : 0.6;
    previous = wide;
    if (units >= 28) break;
  }
  return Math.round((12 + Math.max(1, units + 0.25) * 11) * 20);
}

export function editorialColumns(rows: string[][], available: number) {
  const columns = rows[0]!.map((label, index) => {
    const data = rows
      .slice(1)
      .map((row) => row[index]!.trim())
      .filter((value) => value && !/^[-—–]$/u.test(value));
    // A short status or a missing amount should not shift the figures above it.
    const labels = data.filter((value) => !amount.test(value));
    const numeric =
      data.length > 0 &&
      labels.length * 3 <= data.length &&
      labels.every((value) => value.length <= 4);
    const header = measure(label);
    const unit = label.match(/[（(][^（）()]+[）)]$/u)?.[0];
    const content = data.reduce(
      (largest, value) => Math.max(largest, measure(value)),
      minimumCellWidth
    );
    const width = Math.max(header, content);
    const body = numeric ? content : Math.min(content, (12 + 6 * 11) * 20);
    return {
      numeric,
      width,
      min: Math.max(header, body),
      wrapped: Math.max(body, unit ? measure(unit) : 0, Math.ceil((header + 12 * 20) / 2))
    };
  });
  // Let wide headers wrap before narrowing short names or splitting a number.
  if (columns.reduce((sum, col) => sum + col.min, 0) > available)
    for (const column of columns) column.min = column.wrapped;
  const sum = (key: 'min' | 'width') => columns.reduce((total, col) => total + col[key], 0);
  const total = sum('width');
  const floor = sum('min');
  // Preserve short labels and amounts before allowing long explanations to wrap.
  const widths = columns.map(({ width, min }) =>
    Math.floor(
      total <= available
        ? width + (available - total) / columns.length
        : floor <= available
          ? min + ((width - min) * (available - floor)) / (total - floor)
          : minimumCellWidth +
            ((min - minimumCellWidth) * (available - minimumCellWidth * columns.length)) /
              (floor - minimumCellWidth * columns.length)
    )
  );
  widths[widths.length - 1]! += available - widths.reduce((sum, width) => sum + width, 0);
  return { widths, numeric: columns.map((column) => column.numeric) };
}
