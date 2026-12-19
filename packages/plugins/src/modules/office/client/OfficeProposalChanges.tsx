import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { isSourceDocumentFormat } from '@keeco/shared/domain/documentFormat';
import {
  type DocxBlock,
  type OfficeElement,
  type OfficeInspectResult,
  type OfficeProposalSummary,
  type OfficeSelection,
  type XlsxSheet
} from '@keeco/shared/api/types/office';
import { sheetCellPosition, sheetWindowCovers } from './officeSheetWindow';
import { officeSlideLayoutLabels } from './OfficePptAdvancedTools';
import { officeThemeLayoutNames } from './officeThemeLayoutNames';

type Entry = { label: string; content: string; format?: string };
type Change = {
  key: string;
  label: string;
  before?: string;
  after?: string;
  beforeFormat?: string;
  afterFormat?: string;
};
export interface SourceProposalPatch {
  startCharacter: number;
  endCharacter: number;
  expectedText: string;
  replacement: string;
}

export function officeProposalSummary(proposal: OfficeProposalSummary): string {
  if (proposal.candidate?.summary?.trim()) return proposal.candidate.summary.trim();
  const sourceCount = sourceProposalPatches(proposal.candidate).length;
  if (sourceCount) return interfaceCopy('{{v0}} 处原文修改', { v0: sourceCount });
  const slideCount = proposal.candidate?.slides?.length ?? 0;
  return slideCount
    ? interfaceCopy('{{v0}} 页候选内容', { v0: slideCount })
    : interfaceCopy('修改内容待核对');
}

export function sourceProposalPatches(view?: OfficeInspectResult): SourceProposalPatch[] {
  if (!isSourceDocumentFormat(view?.kind) || !view?.commands?.length) return [];
  const valid = view.commands.every(
    (command) =>
      command.type === 'patchSourceRange' &&
      Number.isSafeInteger(command.startCharacter) &&
      Number.isSafeInteger(command.endCharacter) &&
      (command.startCharacter as number) >= 0 &&
      (command.endCharacter as number) >= (command.startCharacter as number) &&
      typeof command.expectedText === 'string' &&
      typeof command.replacement === 'string' &&
      [...command.expectedText].length ===
        (command.endCharacter as number) - (command.startCharacter as number)
  );
  if (!valid) return [];
  return view.commands.map((command) => ({
    startCharacter: command.startCharacter as number,
    endCharacter: command.endCharacter as number,
    expectedText: command.expectedText as string,
    replacement: command.replacement as string
  }));
}
const styleLabels: Record<string, string> = {
  bold: '加粗',
  italic: '斜体',
  underline: '下划线',
  doubleUnderline: '双下划线',
  strike: '删除线',
  doubleStrike: '双删除线',
  fontSizePt: '字号',
  textColor: '文字颜色',
  fillColor: '填充',
  fillPattern: '填充图案',
  align: '对齐',
  vertical: '垂直对齐',
  textRotation: '文字旋转',
  indent: '缩进',
  shrinkToFit: '缩小字体填充',
  wrapText: '自动换行',
  numberFormat: '数字格式',
  numberFormatId: '内置数字格式',
  style: '段落样式',
  styleName: '单元格样式',
  highlight: '高亮',
  verticalAlign: '上下标',
  vertAlign: '上下标',
  fontLatin: '西文字体',
  fontEa: '中文字体',
  fontName: '字体',
  diagonalBorder: '对角边框',
  lineColor: '线条颜色',
  lineWidthPt: '线条宽度',
  lineDash: '线型',
  transparency: '透明度',
  grayscale: '灰度',
  locked: '锁定',
  formulaHidden: '隐藏公式',
  readingOrder: '阅读顺序',
  lineStartArrow: '起点箭头',
  lineEndArrow: '终点箭头',
  lineTransparency: '线条透明度',
  fillTransparency: '填充透明度',
  shadow: '阴影',
  glow: '发光',
  softEdgePt: '柔化边缘',
  shapePreset: '形状',
  textAnchor: '文字锚点',
  autoFit: '自动调整',
  highlightColor: '高亮颜色',
  color: '文字颜色',
  latin: '西文字体',
  ea: '中文字体',
  characterSpacingPt: '字符间距',
  baseline: '基线',
  lineSpacing: '行距',
  spaceBeforePt: '段前间距',
  spaceAfterPt: '段后间距',
  indentLevel: '缩进级别',
  bullet: '项目符号',
  bulletChar: '符号字符',
  bulletColor: '符号颜色',
  bulletNumberType: '编号类型',
  textColumns: '分栏',
  textDirection: '文字方向',
  hyperlink: '链接',
  rotationDeg: '旋转角度',
  flipH: '水平翻转',
  flipV: '垂直翻转',
  border: '边框',
  underlineColor: '下划线颜色',
  shading: '底纹',
  characterBorder: '字符边框',
  emphasisMark: '着重号',
  hidden: '隐藏文字',
  noProof: '不检查拼写',
  rtl: '从右到左',
  webHidden: '网页中隐藏',
  caps: '全部大写',
  smallCaps: '小型大写',
  specVanish: '特殊视图隐藏',
  complexScript: '复杂文本',
  characterScale: '字符缩放',
  lineSpacingPercent: '行距百分比',
  lineSpacingPt: '固定行距',
  lineSpacingRule: '行距规则',
  firstLineChars: '首行缩进字符',
  leftChars: '左缩进字符',
  hangingChars: '悬挂缩进字符',
  rightChars: '右缩进字符',
  positionPt: '基线偏移',
  kerningPt: '字距调整',
  spaceBeforeLines: '段前行数',
  spaceAfterLines: '段后行数',
  borderColor: '边框颜色',
  outline: '空心',
  emboss: '阳文',
  imprint: '阴文',
  keepNext: '与下段同页',
  keepLines: '段中不分页',
  widowControl: '孤行控制',
  pageBreakBefore: '段前分页',
  contextualSpacing: '按样式合并间距',
  snapToGrid: '对齐网格',
  autoSpaceDE: '中西文间距',
  autoSpaceDN: '中文数字间距',
  overflowPunct: '标点溢出',
  wordWrap: '允许西文断词',
  rightToLeft: '从右到左',
  suppressAutoHyphens: '禁用自动断字',
  suppressLineNumbers: '不计行号',
  kinsoku: '允许标点压缩',
  topLinePunct: '行首标点压缩',
  adjustRightInd: '自动调整右缩进',
  textAlignment: '字符垂直对齐',
  outlineLevel: '大纲级别',
  paragraphShading: '段落底纹',
  mirrorIndents: '镜像缩进',
  listLevel: '列表级别',
  numberingId: '编号定义'
};
// align carries a horizontal-alignment code from the engine's document model
// (pptx/docx: left/center/right/justify/distribute; xlsx adds fill and the
// continuous/distributed variants). Name it instead of printing the code.
const alignValues: Record<string, string> = {
  left: '左对齐',
  center: '居中',
  right: '右对齐',
  justify: '两端对齐',
  distribute: '分散对齐',
  distributed: '分散对齐',
  centerContinuous: '跨列居中',
  fill: '填充对齐',
  general: '常规'
};
// Run highlight and vertical-align are document-model codes; name them.
const highlightValues: Record<string, string> = {
  none: '无高亮',
  black: '黑色',
  blue: '蓝色',
  cyan: '青色',
  green: '绿色',
  magenta: '品红色',
  red: '红色',
  yellow: '黄色',
  white: '白色',
  darkBlue: '深蓝色',
  darkCyan: '深青色',
  darkGreen: '深绿色',
  darkMagenta: '深品红色',
  darkRed: '深红色',
  darkYellow: '深黄色',
  darkGray: '深灰色',
  lightGray: '浅灰色'
};
const verticalAlignValues: Record<string, string> = {
  baseline: '基线',
  superscript: '上标',
  subscript: '下标'
};
// xlsx cell vertical alignment carries the raw OOXML code.
const cellVerticalValues: Record<string, string> = {
  top: '顶端',
  center: '居中',
  bottom: '底端',
  justify: '两端',
  distributed: '分散'
};
const fillPatternValues: Record<string, string> = {
  solid: '纯色填充',
  none: '无填充',
  gray125: '12.5% 灰',
  gray0625: '6.25% 灰',
  lightGray: '浅灰',
  mediumGray: '中灰',
  darkGray: '深灰',
  lightUp: '浅色上对角线',
  lightDown: '浅色下对角线',
  lightHorizontal: '浅色横线',
  lightVertical: '浅色竖线',
  lightTrellis: '浅色斜线',
  darkUp: '深色上对角线',
  darkDown: '深色下对角线',
  darkHorizontal: '深色横线',
  darkVertical: '深色竖线',
  darkTrellis: '深色斜线'
};
const diagonalBorderValues: Record<string, string> = {
  up: '向上',
  down: '向下',
  both: '双向'
};
const lineDashValues: Record<string, string> = {
  solid: '实线',
  dash: '虚线',
  dot: '点线',
  sysDash: '系统虚线',
  sysDot: '系统点线',
  sysDashDot: '系统点划线',
  sysDashDotDot: '系统双点划线',
  lgDash: '长虚线',
  lgDashDot: '长点划线',
  lgDashDotDot: '长双点划线'
};
const textAnchorValues: Record<string, string> = {
  top: '顶端',
  center: '居中',
  bottom: '底端'
};
const autoFitValues: Record<string, string> = {
  none: '不调整',
  shrinkText: '缩小文字',
  resizeShape: '调整形状'
};
// Common shape presets; an unlisted preset stays as written.
const shapePresetValues: Record<string, string> = {
  rect: '矩形',
  roundRect: '圆角矩形',
  ellipse: '椭圆',
  diamond: '菱形',
  triangle: '三角形',
  hexagon: '六边形',
  chevron: '折角箭头',
  rightArrow: '右箭头',
  leftArrow: '左箭头',
  upArrow: '上箭头',
  downArrow: '下箭头',
  star5: '五角星',
  line: '直线',
  text: '文本框'
};
const readingOrderValues: Record<string, string> = {
  '0': '上下文',
  '1': '从左到右',
  '2': '从右到左'
};
// Slide transitions carry the OOXML show-effect code; name them like the
// transition picker does.
const transitionValues: Record<string, string> = {
  none: '无',
  fade: '淡入淡出',
  push: '推入',
  wipe: '擦除',
  cover: '覆盖',
  zoom: '缩放',
  flip: '翻转',
  cut: '切换'
};
// Chart kind is a document-model code; name it as the chart composer does.
const chartKindValues: Record<string, string> = {
  column: '柱形图',
  bar: '条形图',
  line: '折线图',
  area: '面积图',
  pie: '饼图',
  doughnut: '圆环图'
};
// A PDF page carries every annotation the file declares; its `type` is the raw
// PDF subtype. Name the common ones; an unlisted subtype stays as written.
const pdfAnnotationTypes: Record<string, string> = {
  Text: '批注',
  Highlight: '高亮',
  Underline: '下划线',
  StrikeOut: '删除线',
  Squiggly: '波浪线',
  Square: '方框',
  Circle: '圆形',
  Line: '线条',
  Ink: '手绘',
  FreeText: '文本框',
  Link: '链接',
  Widget: '表单字段',
  FileAttachment: '附件',
  Stamp: '图章',
  Popup: '弹出注释'
};
function slideLayoutLabel(layout: string): string {
  return officeThemeLayoutNames[layout] ?? officeSlideLayoutLabels[layout] ?? layout;
}
/** The slide-level facts a deck edits besides its elements: layout, footer,
 *  page-number placeholder, hidden flag, background and show transition. */
function describeSlide(slide: NonNullable<OfficeInspectResult['slides']>[number]): string {
  const transition = slide.transition;
  const lines = [
    slide.layout ? `版式：${slideLayoutLabel(slide.layout)}` : '',
    slide.footer !== undefined ? `页脚：${slide.footer || '无'}` : '',
    slide.slideNumber ? '显示页码：是' : '',
    slide.hidden ? '隐藏：是' : '',
    slide.backgroundColor ? `背景：${slide.backgroundColor}` : '',
    transition
      ? `切换效果：${transitionValues[transition.effect] ?? transition.effect}${
          transition.durationMs !== undefined ? `（${transition.durationMs} 毫秒）` : ''
        }`
      : ''
  ];
  return lines.filter(Boolean).join('\n');
}
function elementLabel(name: string, kind: string): string {
  if (/title/i.test(name)) return '标题';
  if (/(body|content|text)/i.test(name)) return '正文';
  if (kind === 'picture') return '图片';
  if (kind === 'table') return '表格';
  if (kind === 'chart') return '图表';
  return name || kind;
}
function wordBlockLabel(block: DocxBlock): string {
  if (block.type === 'table') {
    return block.rows !== undefined && block.columns !== undefined
      ? `表格 · ${block.rows} 行 × ${block.columns} 列`
      : '表格';
  }
  const location =
    block.type === 'cell'
      ? block.row !== undefined && block.column !== undefined
        ? `表格第 ${block.row + 1} 行、第 ${block.column + 1} 列`
        : '表格单元格'
      : '段落';
  const text = Array.from(block.text?.replace(/\s+/g, ' ').trim() || '');
  if (!text.length) return block.type === 'paragraph' ? '空白段落' : location;
  return `${location} · ${text.slice(0, 28).join('')}${text.length > 28 || block.truncated ? '…' : ''}`;
}
const bulletValues: Record<string, string> = {
  none: '无',
  char: '字符',
  number: '数字'
};
const bulletNumberTypeValues: Record<string, string> = {
  arabicPeriod: '阿拉伯数字加句点',
  alphaLcPeriod: '小写字母加句点',
  alphaUcPeriod: '大写字母加句点',
  romanLcPeriod: '小写罗马数字加句点',
  romanUcPeriod: '大写罗马数字加句点'
};
const textDirectionValues: Record<string, string> = {
  vert: '竖排',
  vert270: '竖排旋转 270°',
  eaVert: '东亚竖排'
};
// Border carries a different code per model: xlsx cell weight (thin/medium/…),
// docx paragraph (horizontal/box) and docx table (box/outer). One table names
// them all.
const lineSpacingRuleValues: Record<string, string> = {
  exact: '固定值',
  atLeast: '最小值'
};
const textAlignmentValues: Record<string, string> = {
  auto: '自动',
  top: '顶端',
  center: '居中',
  baseline: '基线',
  bottom: '底端'
};
const tabAlignValues: Record<string, string> = {
  left: '左对齐',
  right: '右对齐',
  center: '居中',
  decimal: '小数点',
  bar: '竖线'
};
const tabLeaderValues: Record<string, string> = {
  dot: '点线',
  hyphen: '短划线',
  underscore: '下划线'
};
const borderValues: Record<string, string> = {
  thin: '细线',
  medium: '中等线',
  thick: '粗线',
  double: '双线',
  dashed: '虚线',
  dotted: '点线',
  horizontal: '横线',
  box: '方框',
  outer: '外框'
};
const codeValueLabels: Record<string, Record<string, string>> = {
  align: alignValues,
  border: borderValues,
  bullet: bulletValues,
  bulletNumberType: bulletNumberTypeValues,
  highlight: highlightValues,
  verticalAlign: verticalAlignValues,
  vertAlign: verticalAlignValues,
  vertical: cellVerticalValues,
  fillPattern: fillPatternValues,
  diagonalBorder: diagonalBorderValues,
  lineDash: lineDashValues,
  textAnchor: textAnchorValues,
  autoFit: autoFitValues,
  shapePreset: shapePresetValues,
  readingOrder: readingOrderValues,
  textDirection: textDirectionValues,
  lineSpacingRule: lineSpacingRuleValues,
  textAlignment: textAlignmentValues
};
const cellAnchorValues: Record<string, string> = {
  top: '顶端',
  center: '居中',
  bottom: '底端'
};
const tableStyleFlags: Array<[keyof NonNullable<OfficeElement['tableStyle']>, string]> = [
  ['firstRow', '首行'],
  ['lastRow', '末行'],
  ['firstColumn', '首列'],
  ['lastColumn', '末列'],
  ['bandRow', '镶边行'],
  ['bandColumn', '镶边列']
];
/** A native table's banding/header emphasis. The styleId is an opaque
 *  DrawingML GUID and carries no readable name, so only the flags are shown. */
function describeTableStyle(element: OfficeElement): string[] {
  const style = element.tableStyle;
  const geometry = element.tableGeometry;
  const lines = [
    ...(style
      ? [
          (() => {
            const on = tableStyleFlags
              .filter(([key]) => style[key] === true)
              .map(([, label]) => label);
            return on.length ? `表格样式：${on.join('、')}` : '';
          })()
        ]
      : []),
    // A native table's declared row heights and column widths set how the grid
    // lays out; the cell text alone does not carry them.
    geometry && geometry.rowHeights.length ? `表格行高：${geometry.rowHeights.join('、')} pt` : '',
    geometry && geometry.columnWidths.length
      ? `表格列宽：${geometry.columnWidths.join('、')} pt`
      : '',
    geometry?.headerRows ? `表头行数：${geometry.headerRows}` : ''
  ].filter(Boolean);
  return lines;
}
/** An element's position and size in points (EMU is 12700 per point). */
function describeGeometry(element: OfficeElement): string[] {
  const pt = (emu: number | undefined) =>
    emu === undefined ? undefined : Math.round((emu / 12700) * 10) / 10;
  const x = pt(element.xEmu);
  const y = pt(element.yEmu);
  const width = pt(element.cxEmu);
  const height = pt(element.cyEmu);
  const parts = [
    x !== undefined || y !== undefined ? `位置：${x ?? 0}, ${y ?? 0} pt` : '',
    width !== undefined || height !== undefined ? `尺寸：${width ?? 0} × ${height ?? 0} pt` : ''
  ].filter(Boolean);
  return parts;
}
const listFormatValues: Record<string, string> = {
  bullet: '项目符号',
  decimal: '阿拉伯数字',
  decimalZero: '前导零数字',
  lowerLetter: '小写字母',
  upperLetter: '大写字母',
  lowerRoman: '小写罗马数字',
  upperRoman: '大写罗马数字',
  chineseCounting: '中文数字',
  chineseCountingThousand: '中文数字（千）'
};
/** A Word paragraph's own breaks and inline controls: a page/column break, a
 *  checkbox state and its bookmark anchors. */
function describeWordBlock(block: DocxBlock): string[] {
  const lines = [
    block.sectionIndex !== undefined ? `节：${block.sectionIndex + 1}` : '',
    block.hasHyperlinks ? '含链接：是' : '',
    block.parentTable ? `所属表格：${block.parentTable}` : '',
    block.textSegments && block.textSegments.length > 1
      ? `文字分段：${block.textSegments.join(' ｜ ')}`
      : '',
    ...(block.images ?? [])
      .filter((image) => !image.previewable)
      .map(
        (image) =>
          `图片（${image.imageId}）：不可预览${
            image.reason ? `（${imageReasonValues[image.reason] ?? image.reason}）` : ''
          }`
      ),
    block.pageBreakBefore ? '段前分页：是' : '',
    block.columnBreak ? '分栏符：是' : '',
    block.checkbox ? `待办：${block.checkbox.checked ? '已完成' : '未完成'}` : '',
    block.bookmarks?.length ? `书签：${block.bookmarks.map((mark) => mark.name).join('、')}` : '',
    // Inline objects are nested stories, not part of the paragraph text, so a
    // diff over text alone would miss an added shape, text box or ruby guide.
    ...(block.shapes ?? []).map(
      (shape) =>
        `形状：${shapePresetValues[shape.preset] ?? shape.preset}（${shape.widthPt} × ${shape.heightPt} pt）`
    ),
    ...(block.textBoxes ?? []).map(
      (box) => `文本框：${box.text}（${box.widthPt} × ${box.heightPt} pt）`
    ),
    ...(block.ruby ?? []).map((guide) => `注音：${guide.text}（${guide.rubyText}）`),
    // A run's link target and footnote/endnote reference are carried on the
    // run, not the paragraph text, so a text-only diff drops them.
    ...(block.runs ?? []).flatMap((run, index) => {
      const parts = [
        run.link ? `链接：${run.link}` : '',
        run.note ? `${run.note.kind === 'footnote' ? '脚注' : '尾注'} ${run.note.id}` : ''
      ].filter(Boolean);
      return parts.length ? [`片段 ${index + 1}（${run.text}）：${parts.join('、')}`] : [];
    }),
    ...(block.textBaseFormat
      ? [`基础格式：${describe({ ...block.textBaseFormat }).replace(/\n/g, '、')}`]
      : [])
  ].filter(Boolean);
  return lines;
}
const wordVerticalValues: Record<string, string> = {
  top: '顶端',
  middle: '居中',
  bottom: '底端'
};
const wordTextDirectionValues: Record<string, string> = {
  lrTb: '从左到右',
  tbRl: '从右到左',
  btLr: '从下到上'
};
/** A Word table's cell-level shading, alignment and per-row height/repeat, none
 *  of which the table block's own format fields carry. */
function describeWordTable(block: DocxBlock): string[] {
  if (block.type !== 'table') return [];
  const margins = block.cellMarginsPt;
  const table = [
    block.tableStyle ? `表格样式：${block.tableStyle}` : '',
    block.border ? `表格边框：${borderValues[block.border] ?? block.border}` : '',
    margins
      ? `默认单元格边距：上 ${margins.top ?? 0} · 左 ${margins.left ?? 0} · 下 ${margins.bottom ?? 0} · 右 ${margins.right ?? 0} pt`
      : ''
  ].filter(Boolean);
  const cells = (block.cells ?? []).flatMap((cell) => {
    const format = [
      cell.background ? `填充：#${cell.background}` : '',
      cell.verticalAlign
        ? `垂直对齐：${wordVerticalValues[cell.verticalAlign] ?? cell.verticalAlign}`
        : '',
      cell.textDirection ? `文字方向：${wordTextDirectionValues[cell.textDirection]}` : '',
      cell.noWrap ? '不换行' : '',
      cell.fitText ? '缩小填充' : '',
      cell.widthPt !== undefined ? `列宽：${cell.widthPt} pt` : '',
      cell.cellMarginPt !== undefined ? `边距：${cell.cellMarginPt} pt` : '',
      cell.border === 'box' ? '单元格边框：方框' : '',
      cell.hideMark ? '隐藏单元格标记' : ''
    ].filter(Boolean);
    return format.length ? [`单元格 ${cell.row + 1},${cell.column + 1}：${format.join('、')}`] : [];
  });
  const rows = (block.rowStyles ?? []).flatMap((style) => {
    const format = [
      style.heightPt !== undefined && style.heightRule !== 'auto' ? `行高：${style.heightPt}` : '',
      style.repeatHeader ? '重复标题行' : '',
      style.cantSplit ? '不跨页' : ''
    ].filter(Boolean);
    return format.length ? [`第 ${style.row + 1} 行：${format.join('、')}`] : [];
  });
  return [...table, ...cells, ...rows];
}
type Paragraph = OfficeElement['paragraphs'][number];
/** A paragraph's own alignment, spacing and bullet, or empty when it inherits
 *  every one of them. */
function describeParagraph(paragraph: Paragraph): string {
  return describe({
    align: paragraph.align,
    lineSpacing: paragraph.lineSpacing,
    spaceBeforePt: paragraph.spaceBeforePt,
    spaceAfterPt: paragraph.spaceAfterPt,
    indentLevel: paragraph.indentLevel,
    bullet: paragraph.bullet,
    bulletChar: paragraph.bulletChar,
    bulletColor: paragraph.bulletColor,
    bulletNumberType: paragraph.bulletNumberType
  }).replace(/\n/g, '、');
}
/** Each paragraph and each of its runs, so alignment and span formatting that
 *  the element's own style fields do not carry stay reviewable. */
function describeParagraphs(element: OfficeElement): string[] {
  return (element.paragraphs ?? []).flatMap((paragraph, index) => {
    const own = describeParagraph(paragraph);
    const runs = (paragraph.runs ?? []).flatMap((run, runIndex) => {
      const text = describe(run).replace(/\n/g, '、');
      return text ? [`段落 ${index + 1} 片段 ${runIndex + 1}：${text}`] : [];
    });
    return [...(own ? [`段落 ${index + 1}：${own}`] : []), ...runs];
  });
}
function describe(value: Record<string, unknown>) {
  const lum = value['lum'] as { brightness?: number; contrast?: number } | undefined;
  const lumLines = lum
    ? [
        ...(lum.brightness !== undefined ? [`亮度：${lum.brightness}`] : []),
        ...(lum.contrast !== undefined ? [`对比度：${lum.contrast}`] : [])
      ]
    : [];
  const crop = value['crop'] as
    { left?: number; top?: number; right?: number; bottom?: number } | undefined;
  const cropLines = crop
    ? [
        `裁剪：左 ${crop.left ?? 0}% · 上 ${crop.top ?? 0}% · 右 ${crop.right ?? 0}% · 下 ${crop.bottom ?? 0}%`
      ]
    : [];
  const insets = value['textInsetsEmu'] as
    { left?: number; right?: number; top?: number; bottom?: number } | undefined;
  // A point is 12700 EMU; report the insets in points so a reviewer reads a
  // familiar unit.
  const point = (emu: number | undefined) => Math.round(((emu ?? 0) / 12700) * 10) / 10;
  const insetLines = insets
    ? [
        `文字边距：左 ${point(insets.left)} · 上 ${point(insets.top)} · 右 ${point(insets.right)} · 下 ${point(insets.bottom)} pt`
      ]
    : [];
  const tabStops = value['tabStops'] as
    Array<{ posPt: number; align: string; leader?: string }> | undefined;
  const tabLines = tabStops?.length
    ? [
        `制表位：${tabStops
          .map(
            (tab) =>
              `${tab.posPt} pt ${tabAlignValues[tab.align] ?? tab.align}${
                tab.leader ? `（${tabLeaderValues[tab.leader] ?? tab.leader}）` : ''
              }`
          )
          .join('、')}`
      ]
    : [];
  return [
    ...Object.entries(styleLabels).flatMap(([key, label]) => {
      const entry = value[key];
      if (entry === undefined) return [];
      const text =
        typeof entry === 'boolean'
          ? entry
            ? '是'
            : '否'
          : typeof entry === 'string' || typeof entry === 'number'
            ? (codeValueLabels[key]?.[String(entry)] ?? entry)
            : String(entry);
      return [`${label}：${text}`];
    }),
    ...lumLines,
    ...cropLines,
    ...insetLines,
    ...tabLines
  ].join('\n');
}
function changedLines(before: string, after: string): [string, string] {
  const previous = before.split('\n');
  const next = after.split('\n');
  // Preserve order and duplicate lines. Removing a multiset of shared lines
  // would display a reordered paragraph as two empty strings.
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let previousEnd = previous.length,
    nextEnd = next.length;
  while (
    previousEnd > start &&
    nextEnd > start &&
    previous[previousEnd - 1] === next[nextEnd - 1]
  ) {
    previousEnd--;
    nextEnd--;
  }
  return [previous.slice(start, previousEnd).join('\n'), next.slice(start, nextEnd).join('\n')];
}
const pageNumberFormatValues: Record<string, string> = {
  decimal: '阿拉伯数字',
  upperRoman: '大写罗马数字',
  lowerRoman: '小写罗马数字',
  upperLetter: '大写字母',
  lowerLetter: '小写字母'
};
const encodingValues: Record<string, string> = {
  'utf-8': 'UTF-8',
  'utf-8-bom': 'UTF-8（含 BOM）',
  'utf-16le': 'UTF-16 小端',
  'utf-16be': 'UTF-16 大端'
};
// statistics keys per engine: docx paragraphs/tables/characters, xlsx
// sheets/rows, pdf pages.
const statisticValues: Record<string, string> = {
  paragraphs: '段落数',
  tables: '表格数',
  characters: '字符数',
  sheets: '工作表数',
  rows: '行数',
  pages: '页数'
};
const lineNumberRestartValues: Record<string, string> = {
  newPage: '每页重新编号',
  newSection: '每节重新编号',
  continuous: '连续编号'
};
const textPositionStatusValues: Record<string, string> = {
  partial: '部分可定位',
  unavailable: '无法定位'
};
const pageVerticalAlignValues: Record<string, string> = {
  center: '居中',
  bottom: '底端',
  both: '两端对齐'
};
/** Document-level facts that are not tied to one block: a Word section's page
 *  setup and page background, or a deck's theme and master background. */
function describeDocument(view: OfficeInspectResult): string[] {
  // A partial (selection) view omits the document-level facts entirely, so
  // absence there is not evidence that the setup was removed.
  if (view.partial) return [];
  const layout = view.pageLayout;
  const layoutLines = layout
    ? [
        `页面：${layout.pageSize} · ${
          layout.orientation === 'landscape' ? '横向' : '纵向'
        } · ${layout.widthPt} × ${layout.heightPt} pt`,
        `页边距：上 ${layout.marginTopPt} · 下 ${layout.marginBottomPt} · 左 ${layout.marginLeftPt} · 右 ${layout.marginRightPt} pt`,
        layout.headerDistancePt !== undefined ? `页眉距边：${layout.headerDistancePt} pt` : '',
        layout.footerDistancePt !== undefined ? `页脚距边：${layout.footerDistancePt} pt` : '',
        layout.gutterPt ? `装订线：${layout.gutterPt} pt` : '',
        layout.mirrorMargins ? '镜像页边距：是' : '',
        layout.differentFirstPage ? '首页不同：是' : '',
        layout.columns && layout.columns > 1 ? `分栏：${layout.columns}` : '',
        layout.columnSpacePt !== undefined ? `分栏间距：${layout.columnSpacePt} pt` : '',
        layout.lineGridPt !== undefined ? `行网格：${layout.lineGridPt} pt` : '',
        layout.lineNumbers
          ? `行号：${layout.lineNumberRestart ? lineNumberRestartValues[layout.lineNumberRestart] : '开'}`
          : '',
        layout.pageNumberFormat
          ? `页码格式：${pageNumberFormatValues[layout.pageNumberFormat]}`
          : '',
        layout.pageNumberStart !== undefined ? `起始页码：${layout.pageNumberStart}` : '',
        layout.pageBorder === 'box' ? '页面边框：方框' : '',
        layout.pageVerticalAlign && layout.pageVerticalAlign !== 'top'
          ? `垂直对齐：${pageVerticalAlignValues[layout.pageVerticalAlign]}`
          : ''
      ].filter(Boolean)
    : [];
  const theme = view.theme;
  return [
    ...layoutLines,
    view.documentBackground ? `页面背景：${view.documentBackground}` : '',
    theme ? `主题：${theme.label}` : '',
    view.masterBackground?.startsWith('#') ? `母版背景：${view.masterBackground}` : '',
    // Footnote/endnote text is a separate story from the body; a change to the
    // note's words never touches a block's text.
    ...(view.notes ?? []).map(
      (note) => `${note.kind === 'footnote' ? '脚注' : '尾注'} ${note.id}：${note.text}`
    )
  ].filter(Boolean);
}
const pageOrientationValues: Record<string, string> = {
  portrait: '纵向',
  landscape: '横向'
};
const pageOrderValues: Record<string, string> = {
  downThenOver: '先列后行',
  overThenDown: '先行后列'
};
const cellCommentsValues: Record<string, string> = {
  none: '不打印',
  asDisplayed: '按显示',
  atEnd: '末尾集中'
};
const printErrorsValues: Record<string, string> = {
  displayed: '显示错误值',
  blank: '留空',
  dash: '显示为 --'
};
/** A worksheet's print setup: orientation, paper, scale, area, titles, breaks
 *  and header/footer options. None of these change a cell, but each changes
 *  what the printed page looks like. */
function describeSheetPrint(sheet: XlsxSheet): string[] {
  const print = sheet.printOptions;
  const fit = sheet.pageFit;
  return [
    sheet.pageOrientation ? `页面方向：${pageOrientationValues[sheet.pageOrientation]}` : '',
    sheet.paperSize ? `纸张：${sheet.paperSize}` : '',
    sheet.pageScale !== undefined && sheet.pageScale !== 100 ? `缩放：${sheet.pageScale}%` : '',
    fit ? `调整为：${fit.width} 页宽 × ${fit.height} 页高` : '',
    sheet.printArea ? `打印区域：${sheet.printArea}` : '',
    sheet.printTitles?.rows ? `重复行：${sheet.printTitles.rows}` : '',
    sheet.printTitles?.columns ? `重复列：${sheet.printTitles.columns}` : '',
    sheet.rowPageBreaks?.length ? `分页行：${sheet.rowPageBreaks.join('、')}` : '',
    sheet.columnPageBreaks?.length ? `分页列：${sheet.columnPageBreaks.join('、')}` : '',
    sheet.firstPageNumber !== undefined ? `起始页码：${sheet.firstPageNumber}` : '',
    sheet.pageOrder ? `打印顺序：${pageOrderValues[sheet.pageOrder]}` : '',
    sheet.printBlackAndWhite ? '黑白打印：是' : '',
    sheet.printDraft ? '草稿质量：是' : '',
    sheet.printCopies !== undefined && sheet.printCopies !== 1
      ? `打印份数：${sheet.printCopies}`
      : '',
    sheet.printCellComments ? `批注打印：${cellCommentsValues[sheet.printCellComments]}` : '',
    sheet.printErrors ? `错误值打印：${printErrorsValues[sheet.printErrors]}` : '',
    print?.gridLines === false ? '打印网格线：否' : '',
    print?.headings === false ? '打印行列标号：否' : '',
    print?.horizontalCentered ? '水平居中：是' : '',
    print?.verticalCentered ? '垂直居中：是' : '',
    print?.leftToRight ? '从左到右打印：是' : '',
    sheet.printHeaderFooter?.header ? `页眉：${sheet.printHeaderFooter.header}` : '',
    sheet.printHeaderFooter?.footer ? `页脚：${sheet.printHeaderFooter.footer}` : '',
    sheet.printDifferentFirst ? '首页页眉页脚不同：是' : '',
    sheet.printDifferentOddEven ? '奇偶页页眉页脚不同：是' : ''
  ].filter(Boolean);
}
const viewModeValues: Record<string, string> = {
  normal: '普通视图',
  pageLayout: '页面布局视图',
  pageBreakPreview: '分页预览'
};
/** Column widths / row heights that differ from the default, so the dense
 *  per-window map does not print every untouched size as a change. */
function customSizes(
  label: string,
  sizes: Record<string | number, number> | undefined,
  fallback: number | undefined
): string[] {
  if (!sizes || fallback === undefined) return [];
  const changed = Object.entries(sizes)
    .filter(([, size]) => Math.abs(size - fallback) > 0.0001)
    .map(([key, size]) => `${key}=${size}`);
  return changed.length ? [`${label}：${changed.join('、')}`] : [];
}
function columnLetter(column: number): string {
  let value = column;
  let label = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    label = String.fromCharCode(65 + remainder) + label;
    value = Math.floor((value - 1) / 26);
  }
  return label;
}
/** Charts and pivot tables placed on a sheet: their title, placement range and
 *  (for pivots) the source fields. The chart SVG is not compared — its text
 *  already lists categories and series, and the SVG differs on every redraw. */
function describeSheetObjects(sheet: XlsxSheet): string[] {
  return [
    ...(sheet.charts ?? []).map((chart) => {
      const place = `${columnLetter(chart.column)}${chart.row}${
        chart.offsetX || chart.offsetY
          ? ` · 偏移 ${Math.round(chart.offsetX)}, ${Math.round(chart.offsetY)} px`
          : ''
      }`;
      const lost = [
        chart.dataSourceDeleted?.length
          ? `数据源已删除：${chart.dataSourceDeleted.join('、')}`
          : '',
        chart.titleSourceDeleted ? '标题数据源已删除' : ''
      ].filter(Boolean);
      return `图表「${chart.name}」：${chart.title || '无标题'} · 位置 ${place}${
        lost.length ? `（${lost.join('、')}）` : ''
      }`;
    }),
    ...(sheet.pivots ?? []).map((pivot) => {
      const summary = pivot.summary;
      const fields = summary
        ? [
            summary.source ? `数据源 ${summary.source}` : '',
            summary.rows.length ? `行 ${summary.rows.map((field) => field.name).join('、')}` : '',
            summary.columns.length
              ? `列 ${summary.columns.map((field) => field.name).join('、')}`
              : '',
            summary.values.length
              ? `值 ${summary.values.map((field) => field.name).join('、')}`
              : ''
          ].filter(Boolean)
        : [];
      return `数据透视表「${pivot.name}」：${pivot.ref}${fields.length ? `（${fields.join(' · ')}）` : ''}`;
    })
  ];
}
/** A worksheet's own structure and on-screen view: merged ranges, frozen panes,
 *  the auto-filter, Excel tables, row/column sizes and hidden state, and the
 *  view toggles. None of these live in a cell, so a cell-only diff drops them. */
function describeSheetStructure(sheet: XlsxSheet): string[] {
  const margins = sheet.pageMargins;
  return [
    sheet.rowCount ? `行数：${sheet.rowCount}` : '',
    sheet.columnCount ? `列数：${sheet.columnCount}` : '',
    sheet.mergedCells?.length ? `合并单元格：${sheet.mergedCells.join('、')}` : '',
    sheet.frozenRows ? `冻结行：${sheet.frozenRows}` : '',
    sheet.frozenColumns ? `冻结列：${sheet.frozenColumns}` : '',
    sheet.autoFilter ? `自动筛选：${sheet.autoFilter}` : '',
    ...(sheet.filterColumns ?? []).map(
      (filter) => `筛选列 ${filter.colId + 1}：${filter.values.join('、')}`
    ),
    ...(sheet.tables ?? []).map((table) => {
      const flags = [
        table.headerRows !== undefined && table.headerRows !== 1
          ? `标题行 ${table.headerRows}`
          : '',
        table.totalRows ? `汇总行 ${table.totalRows}` : '',
        table.rowStripes ? '镶边行' : '',
        table.columnStripes ? '镶边列' : '',
        table.firstColumn ? '首列突出' : '',
        table.lastColumn ? '末列突出' : ''
      ].filter(Boolean);
      return `表格 ${table.name}：${table.ref} · ${table.style}${flags.length ? `（${flags.join('、')}）` : ''}`;
    }),
    sheet.hiddenColumns?.length ? `隐藏列：${sheet.hiddenColumns.join('、')}` : '',
    sheet.hiddenRows?.length ? `隐藏行：${sheet.hiddenRows.join('、')}` : '',
    // dimensionView fills every column/row in the window with its default size,
    // so only the entries that differ from the default carry a real change.
    ...customSizes('列宽', sheet.columnWidths, sheet.defaultColumnWidth),
    ...customSizes('行高', sheet.rowHeights, sheet.defaultRowHeight),
    sheet.defaultColumnWidth !== undefined ? `默认列宽：${sheet.defaultColumnWidth}` : '',
    sheet.defaultRowHeight !== undefined ? `默认行高：${sheet.defaultRowHeight}` : '',
    sheet.zeroHeight ? '零高度隐藏行：是' : '',
    margins
      ? `页边距：左 ${margins.left} · 右 ${margins.right} · 上 ${margins.top} · 下 ${margins.bottom} 英寸`
      : '',
    sheet.rightToLeft ? '从右到左：是' : '',
    sheet.showFormulas ? '显示公式：是' : '',
    sheet.showGridLines === false ? '显示网格线：否' : '',
    sheet.showRowColHeaders === false ? '显示行列标号：否' : '',
    sheet.showZeros === false ? '显示零值：否' : '',
    sheet.zoomScale !== undefined && sheet.zoomScale !== 100 ? `缩放比例：${sheet.zoomScale}%` : '',
    sheet.zoomScaleNormalView !== undefined && sheet.zoomScaleNormalView !== 100
      ? `普通视图缩放：${sheet.zoomScaleNormalView}%`
      : '',
    sheet.zoomScalePageLayoutView !== undefined && sheet.zoomScalePageLayoutView !== 100
      ? `页面视图缩放：${sheet.zoomScalePageLayoutView}%`
      : '',
    sheet.pageBreakZoom !== undefined && sheet.pageBreakZoom !== 100
      ? `分页预览缩放：${sheet.pageBreakZoom}%`
      : '',
    sheet.zoomToFit ? '按窗口缩放：是' : '',
    sheet.showRuler ? '显示标尺：是' : '',
    sheet.hideWhitespace ? '分页预览隐藏空白：是' : '',
    sheet.viewMode ? `视图模式：${viewModeValues[sheet.viewMode]}` : '',
    sheet.outlineSymbols === false ? '分级显示符号：隐藏' : '',
    sheet.outlineSummaryBelow === false ? '汇总行在上方：是' : '',
    sheet.outlineSummaryRight === false ? '汇总列在左侧：是' : '',
    sheet.autoPageBreaks === false ? '自动分页：否' : '',
    sheet.printHeaderScalesWithDoc === false ? '页眉页脚随页面缩放：否' : '',
    sheet.printHeaderAlignWithMargins === false ? '页眉页脚对齐页边距：否' : '',
    sheet.pivotRanges?.length ? `透视输出区域：${sheet.pivotRanges.join('、')}` : '',
    // A sheet that becomes read-only, or can no longer be renamed/deleted,
    // changes what the reviewer can do; the engine states the reason.
    sheet.editable === false
      ? `可编辑：否${sheet.readOnlyReason ? `（${sheet.readOnlyReason}）` : ''}${
          sheet.readOnlyCode
            ? `［${readOnlyCodeValues[sheet.readOnlyCode] ?? sheet.readOnlyCode}］`
            : ''
        }`
      : '',
    sheet.pivotReadOnly ? '透视区域只读：是' : '',
    sheet.renameBlocked ? `不可重命名${sheet.renameReason ? `：${sheet.renameReason}` : ''}` : '',
    sheet.deleteBlocked ? `不可删除${sheet.deleteReason ? `：${sheet.deleteReason}` : ''}` : ''
  ].filter(Boolean);
}
const structureConstraintValues: Record<string, string> = {
  protected_workbook: '工作簿受保护',
  external_or_structured_references: '含外部链接或结构化对象'
};
const readOnlyCodeValues: Record<string, string> = {
  protected_worksheet: '工作表受保护',
  protected_workbook: '工作簿受保护',
  structured_workbook: '结构化工作簿',
  sparse_range_exceeded: '稀疏范围过大'
};
const capabilityValues: Record<string, string> = {
  preserveOnly: '仅保留',
  readOnly: '只读',
  rejected: '不支持'
};
const imageReasonValues: Record<string, string> = {
  external: '外部图片',
  unsupported: '不支持的格式',
  missing: '图片缺失'
};
const wordVerticalValues: Record<string, string> = {
  top: '顶端',
  middle: '居中',
  bottom: '底端'
};
const wordTextDirectionValues: Record<string, string> = {
  lrTb: '从左到右',
  tbRl: '从右到左',
  btLr: '从下到上'
};
/** A Word table's cell-level shading, alignment and per-row height/repeat, none
 *  of which the table block's own format fields carry. */
function describeWordTable(block: DocxBlock): string[] {
  if (block.type !== 'table') return [];
  const margins = block.cellMarginsPt;
  const table = [
    block.tableStyle ? `表格样式：${block.tableStyle}` : '',
    block.border ? `表格边框：${borderValues[block.border] ?? block.border}` : '',
    margins
      ? `默认单元格边距：上 ${margins.top ?? 0} · 左 ${margins.left ?? 0} · 下 ${margins.bottom ?? 0} · 右 ${margins.right ?? 0} pt`
      : '',
    block.gridWidthsPt?.length ? `列宽：${block.gridWidthsPt.join('、')} pt` : '',
    block.widthPercent !== undefined
      ? `表格宽度：${block.widthPercent}%`
      : block.widthPt !== undefined
        ? `表格宽度：${block.widthPt} pt`
        : '',
    block.widthMode ? `宽度方式：${block.widthMode === 'full' ? '满宽' : '按内容'}` : '',
    block.autofit !== undefined ? `自动调整：${block.autofit ? '是' : '否'}` : '',
    block.align ? `表格对齐：${alignValues[block.align] ?? block.align}` : '',
    block.background ? `表格底纹：#${block.background}` : '',
    block.indentPt !== undefined ? `表格缩进：${block.indentPt} pt` : '',
    ...(block.layoutWarnings ?? []).map((warning) => `布局警告：${warning}`)
  ].filter(Boolean);
  const cells = (block.cells ?? []).flatMap((cell) => {
    const format = [
      cell.background ? `填充：#${cell.background}` : '',
      cell.verticalAlign
        ? `垂直对齐：${wordVerticalValues[cell.verticalAlign] ?? cell.verticalAlign}`
        : '',
      cell.textDirection ? `文字方向：${wordTextDirectionValues[cell.textDirection]}` : '',
      cell.noWrap ? '不换行' : '',
      cell.fitText ? '缩小填充' : '',
      cell.widthPt !== undefined ? `列宽：${cell.widthPt} pt` : '',
      cell.cellMarginPt !== undefined ? `边距：${cell.cellMarginPt} pt` : '',
      cell.border === 'box' ? '单元格边框：方框' : '',
      cell.hideMark ? '隐藏单元格标记' : ''
    ].filter(Boolean);
    return format.length ? [`单元格 ${cell.row + 1},${cell.column + 1}：${format.join('、')}`] : [];
  });
  const rows = (block.rowStyles ?? []).flatMap((style) => {
    const format = [
      style.heightPt !== undefined && style.heightRule !== 'auto' ? `行高：${style.heightPt}` : '',
      style.repeatHeader ? '重复标题行' : '',
      style.cantSplit ? '不跨页' : ''
    ].filter(Boolean);
    return format.length ? [`第 ${style.row + 1} 行：${format.join('、')}`] : [];
  });
  return [...table, ...cells, ...rows];
}
type Paragraph = OfficeElement['paragraphs'][number];
/** A paragraph's own alignment, spacing and bullet, or empty when it inherits
 *  every one of them. */
function describeParagraph(paragraph: Paragraph): string {
  return describe({
    align: paragraph.align,
    lineSpacing: paragraph.lineSpacing,
    spaceBeforePt: paragraph.spaceBeforePt,
    spaceAfterPt: paragraph.spaceAfterPt,
    indentLevel: paragraph.indentLevel,
    bullet: paragraph.bullet,
    bulletChar: paragraph.bulletChar,
    bulletColor: paragraph.bulletColor,
    bulletNumberType: paragraph.bulletNumberType
  }).replace(/\n/g, '、');
}
/** Each paragraph and each of its runs, so alignment and span formatting that
 *  the element's own style fields do not carry stay reviewable. */
function describeParagraphs(element: OfficeElement): string[] {
  return (element.paragraphs ?? []).flatMap((paragraph, index) => {
    const own = describeParagraph(paragraph);
    const runs = (paragraph.runs ?? []).flatMap((run, runIndex) => {
      const text = describe(run).replace(/\n/g, '、');
      return text ? [`段落 ${index + 1} 片段 ${runIndex + 1}：${text}`] : [];
    });
    return [...(own ? [`段落 ${index + 1}：${own}`] : []), ...runs];
  });
}
function describe(value: Record<string, unknown>) {
  const lum = value['lum'] as { brightness?: number; contrast?: number } | undefined;
  const lumLines = lum
    ? [
        ...(lum.brightness !== undefined ? [`亮度：${lum.brightness}`] : []),
        ...(lum.contrast !== undefined ? [`对比度：${lum.contrast}`] : [])
      ]
    : [];
  const crop = value['crop'] as
    { left?: number; top?: number; right?: number; bottom?: number } | undefined;
  const cropLines = crop
    ? [
        `裁剪：左 ${crop.left ?? 0}% · 上 ${crop.top ?? 0}% · 右 ${crop.right ?? 0}% · 下 ${crop.bottom ?? 0}%`
      ]
    : [];
  const insets = value['textInsetsEmu'] as
    { left?: number; right?: number; top?: number; bottom?: number } | undefined;
  // A point is 12700 EMU; report the insets in points so a reviewer reads a
  // familiar unit.
  const point = (emu: number | undefined) => Math.round(((emu ?? 0) / 12700) * 10) / 10;
  const insetLines = insets
    ? [
        `文字边距：左 ${point(insets.left)} · 上 ${point(insets.top)} · 右 ${point(insets.right)} · 下 ${point(insets.bottom)} pt`
      ]
    : [];
  const tabStops = value['tabStops'] as
    Array<{ posPt: number; align: string; leader?: string }> | undefined;
  const tabLines = tabStops?.length
    ? [
        `制表位：${tabStops
          .map(
            (tab) =>
              `${tab.posPt} pt ${tabAlignValues[tab.align] ?? tab.align}${
                tab.leader ? `（${tabLeaderValues[tab.leader] ?? tab.leader}）` : ''
              }`
          )
          .join('、')}`
      ]
    : [];
  return [
    ...Object.entries(styleLabels).flatMap(([key, label]) => {
      const entry = value[key];
      if (entry === undefined) return [];
      const text =
        typeof entry === 'boolean'
          ? entry
            ? '是'
            : '否'
          : typeof entry === 'string' || typeof entry === 'number'
            ? (codeValueLabels[key]?.[String(entry)] ?? entry)
            : String(entry);
      return [`${label}：${text}`];
    }),
    ...lumLines,
    ...cropLines,
    ...insetLines,
    ...tabLines
  ].join('\n');
}
function changedLines(before: string, after: string): [string, string] {
  const previous = before.split('\n');
  const next = after.split('\n');
  // Preserve order and duplicate lines. Removing a multiset of shared lines
  // would display a reordered paragraph as two empty strings.
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let previousEnd = previous.length,
    nextEnd = next.length;
  while (
    previousEnd > start &&
    nextEnd > start &&
    previous[previousEnd - 1] === next[nextEnd - 1]
  ) {
    previousEnd--;
    nextEnd--;
  }
  return [previous.slice(start, previousEnd).join('\n'), next.slice(start, nextEnd).join('\n')];
}
const pageNumberFormatValues: Record<string, string> = {
  decimal: '阿拉伯数字',
  upperRoman: '大写罗马数字',
  lowerRoman: '小写罗马数字',
  upperLetter: '大写字母',
  lowerLetter: '小写字母'
};
const encodingValues: Record<string, string> = {
  'utf-8': 'UTF-8',
  'utf-8-bom': 'UTF-8（含 BOM）',
  'utf-16le': 'UTF-16 小端',
  'utf-16be': 'UTF-16 大端'
};
// statistics keys per engine: docx paragraphs/tables/characters, xlsx
// sheets/rows, pdf pages.
const statisticValues: Record<string, string> = {
  paragraphs: '段落数',
  tables: '表格数',
  characters: '字符数',
  sheets: '工作表数',
  rows: '行数',
  pages: '页数'
};
const lineNumberRestartValues: Record<string, string> = {
  newPage: '每页重新编号',
  newSection: '每节重新编号',
  continuous: '连续编号'
};
const textPositionStatusValues: Record<string, string> = {
  partial: '部分可定位',
  unavailable: '无法定位'
};
const pageVerticalAlignValues: Record<string, string> = {
  center: '居中',
  bottom: '底端',
  both: '两端对齐'
};
/** Document-level facts that are not tied to one block: a Word section's page
 *  setup and page background, or a deck's theme and master background. */
function describeDocument(view: OfficeInspectResult): string[] {
  // A partial (selection) view omits the document-level facts entirely, so
  // absence there is not evidence that the setup was removed.
  if (view.partial) return [];
  const layout = view.pageLayout;
  const layoutLines = layout
    ? [
        `页面：${layout.pageSize} · ${
          layout.orientation === 'landscape' ? '横向' : '纵向'
        } · ${layout.widthPt} × ${layout.heightPt} pt`,
        `页边距：上 ${layout.marginTopPt} · 下 ${layout.marginBottomPt} · 左 ${layout.marginLeftPt} · 右 ${layout.marginRightPt} pt`,
        layout.headerDistancePt !== undefined ? `页眉距边：${layout.headerDistancePt} pt` : '',
        layout.footerDistancePt !== undefined ? `页脚距边：${layout.footerDistancePt} pt` : '',
        layout.gutterPt ? `装订线：${layout.gutterPt} pt` : '',
        layout.mirrorMargins ? '镜像页边距：是' : '',
        layout.differentFirstPage ? '首页不同：是' : '',
        layout.columns && layout.columns > 1 ? `分栏：${layout.columns}` : '',
        layout.columnSpacePt !== undefined ? `分栏间距：${layout.columnSpacePt} pt` : '',
        layout.lineGridPt !== undefined ? `行网格：${layout.lineGridPt} pt` : '',
        layout.lineNumbers
          ? `行号：${layout.lineNumberRestart ? lineNumberRestartValues[layout.lineNumberRestart] : '开'}`
          : '',
        layout.pageNumberFormat
          ? `页码格式：${pageNumberFormatValues[layout.pageNumberFormat]}`
          : '',
        layout.pageNumberStart !== undefined ? `起始页码：${layout.pageNumberStart}` : '',
        layout.pageBorder === 'box' ? '页面边框：方框' : '',
        layout.pageVerticalAlign && layout.pageVerticalAlign !== 'top'
          ? `垂直对齐：${pageVerticalAlignValues[layout.pageVerticalAlign]}`
          : ''
      ].filter(Boolean)
    : [];
  const theme = view.theme;
  return [
    ...layoutLines,
    view.documentBackground ? `页面背景：${view.documentBackground}` : '',
    theme ? `主题：${theme.label}` : '',
    view.masterBackground?.startsWith('#') ? `母版背景：${view.masterBackground}` : '',
    // Footnote/endnote text is a separate story from the body; a change to the
    // note's words never touches a block's text.
    ...(view.notes ?? []).map(
      (note) => `${note.kind === 'footnote' ? '脚注' : '尾注'} ${note.id}：${note.text}`
    ),
    // Header/footer stories belong to a section, not a body block, so the body
    // diff drops a changed header, footer or page number.
    ...(view.pageStories ?? []).flatMap((story, index) => {
      const kinds: Array<[keyof typeof story, string]> = [
        ['header', '页眉'],
        ['footer', '页脚'],
        ['firstHeader', '首页页眉'],
        ['firstFooter', '首页页脚'],
        ['evenHeader', '偶数页页眉'],
        ['evenFooter', '偶数页页脚']
      ];
      return kinds.flatMap(([key, label]) => {
        const paragraphs = story[key];
        if (!paragraphs?.length) return [];
        const text = paragraphs
          .map((paragraph) => paragraphStoryText(paragraph))
          .filter(Boolean)
          .join(' / ');
        return text ? [`第 ${index + 1} 节${label}：${text}`] : [];
      });
    })
  ].filter(Boolean);
}
/** A header/footer paragraph as text, naming a page-number field instead of
 *  printing a bare marker. */
function paragraphStoryText(paragraph: WordPageStoryParagraph): string {
  return paragraph.runs
    .map((run) =>
      'field' in run ? (run.field === 'page' ? '〔页码〕' : `〔${run.field}〕`) : run.text
    )
    .join('');
}
function entries(view?: OfficeInspectResult): Map<string, Entry> {
  const result = new Map<string, Entry>();
  if (!view) return result;
  // Document identity and totals: a renamed title or a changed page/character
  // count is a real change but belongs to no slide, block, sheet or page.
  const meta = [
    view.title ? `标题：${view.title}` : '',
    view.summary ? `摘要：${view.summary}` : '',
    view.pageWidthEmu !== undefined && view.pageHeightEmu !== undefined
      ? `画布：${Math.round((view.pageWidthEmu / 12700) * 10) / 10} × ${
          Math.round((view.pageHeightEmu / 12700) * 10) / 10
        } pt`
      : '',
    view.pageCount !== undefined ? `页数：${view.pageCount}` : '',
    view.layouts?.length ? `版式：${view.layouts.join('、')}` : '',
    view.editable === false
      ? `可编辑：否${view.readOnlyReason ? `（${view.readOnlyReason}）` : ''}`
      : '',
    view.readOnlyCode
      ? `只读原因码：${readOnlyCodeValues[view.readOnlyCode] ?? view.readOnlyCode}`
      : '',
    view.sheetStructureEditable === false
      ? `工作表结构可编辑：否${view.sheetStructureReason ? `（${view.sheetStructureReason}）` : ''}${
          view.sheetStructureConstraint
            ? `［${structureConstraintValues[view.sheetStructureConstraint] ?? view.sheetStructureConstraint}］`
            : ''
        }`
      : '',
    view.sheetRenameEditable === false ? '工作表重命名：否' : '',
    view.annotationEditable === false ? '批注可编辑：否' : '',
    view.pageRotationEditable === false ? '页面旋转可编辑：否' : '',
    view.pageStructureEditable === false ? '页面结构可编辑：否' : '',
    ...(view.createdPdfNotes ?? []).map(
      (note) => `新建批注：${note.clientRef} → ${note.annotationId}`
    ),
    view.encoding ? `编码：${encodingValues[view.encoding] ?? view.encoding}` : '',
    view.characterCount !== undefined ? `字符数：${view.characterCount}` : '',
    view.lineCount !== undefined ? `行数：${view.lineCount}` : '',
    ...Object.entries(view.statistics ?? {}).map(
      ([key, value]) => `${statisticValues[key] ?? key}：${value}`
    )
  ].filter(Boolean);
  // A partial (selection) view carries only the selected objects, so it does
  // not prove the document totals were removed.
  if (!view.partial && meta.length)
    result.set('document:meta', {
      label: interfaceCopy('文档 · 概要'),
      content: meta.join('\n')
    });
  view.slides?.forEach((slide, index) => {
    result.set(`slide:${slide.slideId}`, {
      label: interfaceCopy('幻灯片 · {{v0}}', { v0: index + 1 }),
      content: [`顺序：${index + 1}`, `备注：${slide.notes || '无'}`, describeSlide(slide)]
        .filter(Boolean)
        .join('\n')
    });
    slide.elements.forEach((element) =>
      result.set(`element:${element.elementId}`, {
        label: interfaceCopy('第 {{v0}} 页 · {{v1}}', {
          v0: index + 1,
          v1: elementLabel(element.name, element.kind)
        }),
        content: [
          element.text,
          ...describeGeometry(element),
          element.capability !== 'editableVerified'
            ? `可编辑文字：否（${capabilityValues[element.capability] ?? element.capability}）`
            : '',
          element.transformEditable === false ? '可变换：否' : '',
          element.parentId ? `所属组合：${element.parentId}` : '',
          describe(element as unknown as Record<string, unknown>),
          ...describeParagraphs(element),
          ...describeTableStyle(element),
          ...(element.cells?.map((cell) => {
            const format = [
              cell.fillColor ? `填充：${cell.fillColor}` : '',
              cell.anchor ? `垂直对齐：${cellAnchorValues[cell.anchor] ?? cell.anchor}` : ''
            ].filter(Boolean);
            return `表格 ${cell.row + 1},${cell.column + 1}：${cell.text}${
              cell.editable === false ? '（不可编辑）' : ''
            }${format.length ? `（${format.join('、')}）` : ''}`;
          }) ?? []),
          ...(element.chart
            ? [
                `图表类型：${chartKindValues[element.chart.kind] ?? element.chart.kind}`,
                element.chart.title ? `图表标题：${element.chart.title}` : '',
                element.chart.showLegend !== undefined
                  ? `显示图例：${element.chart.showLegend ? '是' : '否'}`
                  : '',
                `分类：${element.chart.categories.join('、')}`,
                ...element.chart.series.map(
                  (series) =>
                    `${series.name}${
                      series.color
                        ? `（${series.color.startsWith('#') ? series.color : `#${series.color}`}）`
                        : ''
                    }：${series.values.join('、')}`
                )
              ]
            : [])
        ]
          .filter(Boolean)
          .join('\n')
      })
    );
  });
  view.blocks?.forEach((block) =>
    result.set(`word:${block.blockId}`, {
      label: wordBlockLabel(block),
      content: [
        block.text,
        block.type === 'table' ? `${block.rows} 行 × ${block.columns} 列` : '',
        block.editable === false ? '可编辑：否' : '',
        // A heading's outline level and a list item's numbering are carried on
        // the block, not in its text or format, so the text diff drops them.
        block.outlineLevel !== undefined && block.outlineLevel < 9
          ? `大纲级别：${block.outlineLevel + 1}`
          : '',
        block.list
          ? `列表：${block.list.label}（第 ${block.list.level + 1} 级${
              listFormatValues[block.list.format] ? ` · ${listFormatValues[block.list.format]}` : ''
            }）`
          : '',
        ...describeWordBlock(block),
        ...describeWordTable(block),
        ...(block.images?.map(
          (image, index) => `图片 ${index + 1}：${image.alt || '无替代文字'}`
        ) ?? [])
      ]
        .filter(Boolean)
        .join('\n'),
      format: describe({ ...block.format, style: block.style })
    })
  );
  view.sheets?.forEach((sheet, index) => {
    result.set(`sheet:${sheet.sheetId}`, {
      label: interfaceCopy('工作表 · {{v0}}', { v0: sheet.name }),
      content: [
        `名称：${sheet.name} · 顺序：${index + 1}`,
        sheet.tabColor !== undefined
          ? `标签颜色：${sheet.tabColor || '无'}`
          : sheet.tabColored
            ? '标签颜色：主题色'
            : '',
        sheet.visibility
          ? `可见性：${sheet.visibility === 'veryHidden' ? '深度隐藏' : '隐藏'}`
          : sheet.hidden
            ? '可见性：隐藏'
            : '',
        ...(view.partial ? [] : describeSheetStructure(sheet)),
        ...describeSheetObjects(sheet),
        ...describeSheetPrint(sheet)
      ]
        .filter(Boolean)
        .join('\n')
    });
    sheet.cells.forEach((cell) =>
      result.set(`cell:${sheet.sheetId}:${cell.cell}`, {
        label: `${sheet.name} · ${cell.cell}`,
        content: [
          cell.formula ? `公式：=${cell.formula}` : `值：${cell.rawValue ?? cell.value}`,
          cell.formula
            ? cell.calculation === 'deferred'
              ? '结果：待重算'
              : `结果：${cell.value}`
            : '',
          // The number format renders the stored value; a display change with
          // an unchanged value (¥1,234.50 vs 1234.5) is invisible without it.
          cell.displayValue !== undefined && cell.displayValue !== cell.value
            ? `显示：${cell.displayValue}`
            : '',
          cell.formula && cell.calculation === 'deferred' && cell.calculationReason
            ? `重算说明：${cell.calculationReason}`
            : '',
          cell.truncated ? '内容已截断' : '',
          cell.hyperlink !== undefined ? `链接：${cell.hyperlink || '无'}` : '',
          describe({ ...cell.format })
        ]
          .filter(Boolean)
          .join('\n')
      })
    );
  });
  // Workbook-level facts: named ranges, calculation mode and named cell styles.
  // They are not tied to one sheet, so they share one review entry each.
  if (view.definedNames?.length)
    result.set('workbook:names', {
      label: interfaceCopy('工作簿 · 名称管理器'),
      content: view.definedNames.map((entry) => `${entry.name}：${entry.refersTo}`).join('\n')
    });
  if (view.calcMode)
    result.set('workbook:calc', {
      label: interfaceCopy('工作簿 · 计算方式'),
      content: `计算方式：${view.calcMode === 'manual' ? '手动' : '自动'}`
    });
  if (view.cellStyles?.length)
    result.set('workbook:styles', {
      label: interfaceCopy('工作簿 · 单元格样式'),
      content: `样式：${view.cellStyles.map((style) => style.name).join('、')}`
    });
  // Page setup, page background, theme and master background describe the
  // whole document rather than one block. They share one review entry so a
  // margin or paper change is not silently dropped from the diff.
  const documentLines = describeDocument(view);
  if (documentLines.length)
    result.set('document:setup', {
      label: interfaceCopy('文档 · 页面设置'),
      content: documentLines.join('\n')
    });
  // A PDF's bookmarks point at pages and carry titles no page holds; a changed
  // heading or destination is otherwise invisible.
  if (view.outline?.length)
    result.set('pdf:outline', {
      label: interfaceCopy('PDF · 书签'),
      content: view.outline
        .map((entry) => `${'　'.repeat(entry.level)}${entry.title} → 第 ${entry.page} 页`)
        .join('\n')
    });
  view.pages?.forEach((page) => {
    result.set(`pdf-page:${page.page}`, {
      label: interfaceCopy('PDF 页位置 · {{v0}}', { v0: page.page }),
      content: [
        `${page.widthPt} × ${page.heightPt} pt · 旋转 ${page.rotation}°`,
        // A rotated page shows its swapped crop size, and the extracted text
        // is the page's own story: both change without moving the page box.
        page.displayWidthPt !== undefined && page.displayHeightPt !== undefined
          ? `显示尺寸：${page.displayWidthPt} × ${page.displayHeightPt} pt`
          : '',
        page.text ? `文字：${page.text}` : '',
        page.textPositionStatus && page.textPositionStatus !== 'available'
          ? `文字定位：${textPositionStatusValues[page.textPositionStatus]}`
          : '',
        page.truncated ? '文字已截断' : '',
        `视图框：${page.viewBox.join(', ')} pt`,
        ...(page.textLayer
          ? [
              `文字层：${page.textLayer.words.length} 词${
                page.textLayer.truncated ? `（省略 ${page.textLayer.omittedWords} 词）` : ''
              }`
            ]
          : [])
      ]
        .filter(Boolean)
        .join('\n')
    });
    page.annotations.forEach((note) =>
      result.set(`pdf-note:${page.page}:${note.annotationId || note.objectNumber}`, {
        label: interfaceCopy('第 {{v0}} 页 · {{v1}}', {
          v0: page.page,
          v1: interfaceCopy(pdfAnnotationTypes[note.type] ?? note.type)
        }),
        content: [
          note.text,
          `位置：${note.rect.join(', ')} pt`,
          // An annotation without a /NM name is identified only by its object
          // number; naming it lets a reviewer match the diff to the PDF object.
          note.annotationId ? '' : `对象号：${note.objectNumber}`,
          note.editable === false ? '可编辑：否' : ''
        ]
          .filter(Boolean)
          .join('\n')
      })
    );
  });
  return result;
}
export function officeProposalChanges(
  before: OfficeInspectResult | undefined,
  after: OfficeInspectResult,
  useComparisonBase = true
): Change[] {
  const sourcePatches = sourceProposalPatches(after);
  if (sourcePatches.length) {
    return sourcePatches.map((patch, index) => ({
      key: `source:${patch.startCharacter}:${patch.endCharacter}:${index}`,
      label:
        patch.startCharacter === patch.endCharacter
          ? interfaceCopy('原文字符 {{v0}} 处插入', { v0: patch.startCharacter + 1 })
          : interfaceCopy('原文字符 {{v0}}–{{v1}}', {
              v0: patch.startCharacter + 1,
              v1: patch.endCharacter
            }),
      before: patch.expectedText,
      after: patch.replacement
    }));
  }
  if (useComparisonBase && before && after.comparisonBase) before = after.comparisonBase;
  const previous = entries(before),
    next = entries(after);
  const covered = (view: OfficeInspectResult | undefined, key: string) => {
    if (!view?.partial) return true;
    // Spreadsheet catalogues are complete even when their cell windows are
    // partial, and workbook-level facts are not windowed at all. Other format
    // excerpts cannot prove that an unseen item vanished.
    if (key.startsWith('sheet:') || key.startsWith('workbook:')) return true;
    if (!key.startsWith('cell:')) return (view === before ? previous : next).has(key);
    const [, sheetId, address] = key.split(':');
    const sheet = view.sheets?.find((item) => item.sheetId === sheetId);
    // The catalogue is complete, so a removed sheet really is removed. A
    // present sheet without cell coverage, however, is not an empty sheet.
    if (!sheet) return true;
    if (sheet.cells.some((cell) => cell.cell === address)) return true;
    const position = sheetCellPosition(address);
    return Boolean(position && sheetWindowCovers(sheet, true, position.row, position.column));
  };
  return [...new Set([...previous.keys(), ...next.keys()])].flatMap((key) => {
    if (!covered(before, key) || !covered(after, key)) return [];
    const from = previous.get(key),
      to = next.get(key);
    if (from?.content === to?.content && from?.format === to?.format) return [];
    const [beforeContent, afterContent] =
      from && to ? changedLines(from.content, to.content) : [from?.content, to?.content];
    return [
      {
        key,
        label: to?.label || from?.label || key,
        before: beforeContent,
        after: afterContent,
        ...(from?.format !== to?.format
          ? { beforeFormat: from?.format, afterFormat: to?.format }
          : {})
      }
    ];
  });
}

/** Locate only objects that still exist in the current document snapshot. */
export function officeProposalChangeTarget(
  key: string,
  current?: OfficeInspectResult
): Partial<OfficeSelection> | undefined {
  if (!current) return undefined;
  if (key.startsWith('source:') && isSourceDocumentFormat(current.kind)) {
    const match = /^source:(\d+):(\d+):\d+$/.exec(key);
    if (!match) return undefined;
    const startCharacter = Number(match[1]);
    const endCharacter = Number(match[2]);
    if (
      !Number.isSafeInteger(startCharacter) ||
      !Number.isSafeInteger(endCharacter) ||
      endCharacter < startCharacter
    )
      return undefined;
    return {
      startCharacter,
      endCharacter,
      label:
        startCharacter === endCharacter
          ? interfaceCopy('原文字符 {{v0}} 处', { v0: startCharacter + 1 })
          : interfaceCopy('原文字符 {{v0}}–{{v1}}', { v0: startCharacter + 1, v1: endCharacter })
    };
  }
  if (key.startsWith('element:')) {
    const elementId = key.slice('element:'.length);
    const slide = current.slides?.find((item) =>
      item.elements.some((element) => element.elementId === elementId)
    );
    return slide ? { slideId: slide.slideId, elementId } : undefined;
  }
  if (key.startsWith('slide:')) {
    const slideId = key.slice('slide:'.length);
    return current.slides?.some((item) => item.slideId === slideId) ? { slideId } : undefined;
  }
  if (key.startsWith('word:')) {
    const blockId = key.slice('word:'.length);
    return current.blocks?.some((item) => item.blockId === blockId) ? { blockId } : undefined;
  }
  if (key.startsWith('sheet:')) {
    const sheetId = key.slice('sheet:'.length);
    return current.sheets?.some((item) => item.sheetId === sheetId) ? { sheetId } : undefined;
  }
  if (key.startsWith('cell:')) {
    const [, sheetId, cell] = key.split(':');
    return current.sheets?.some((item) => item.sheetId === sheetId) ? { sheetId, cell } : undefined;
  }
  if (key.startsWith('pdf-page:')) {
    const page = Number(key.slice('pdf-page:'.length));
    return current.pages?.some((item) => item.page === page) ? { page } : undefined;
  }
  if (key.startsWith('pdf-note:')) {
    const match = /^pdf-note:(\d+):(.+)$/.exec(key);
    if (!match) return undefined;
    const page = current.pages?.find((item) => item.page === Number(match[1]));
    const note = page?.annotations.find((item) => item.annotationId === match[2]);
    return note?.annotationId ? { page: page!.page, annotationId: note.annotationId } : undefined;
  }
  return undefined;
}

export function OfficeProposalChanges({
  before,
  after,
  stale,
  purpose = 'proposal',
  activeSourcePatchIndex,
  activeChangeKey,
  changeKey,
  onNavigate
}: {
  before?: OfficeInspectResult;
  after?: OfficeInspectResult;
  stale: boolean;
  purpose?: 'proposal' | 'version';
  activeSourcePatchIndex?: number;
  activeChangeKey?: string;
  changeKey?: string;
  onNavigate?: (key: string) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (!after)
    return (
      <p>
        {purpose === 'version'
          ? interfaceCopy('此版本暂未载入内容摘要。')
          : interfaceCopy('提案未返回可核对的内容摘要。')}
      </p>
    );
  // Never compare a stale candidate against a different baseline and present
  // that as the agent's actual edit. Positional Word/PDF IDs are not identity.
  const allChanges = officeProposalChanges(
    stale ? undefined : before,
    after,
    purpose === 'proposal'
  );
  const changes = changeKey ? allChanges.filter((change) => change.key === changeKey) : allChanges;
  const exactSourcePatches = sourceProposalPatches(after).length > 0;
  return (
    <div className="office-proposal-diff">
      {stale ? (
        <p>{interfaceCopy('此提案已过期。以下仅为候选内容，不能与当前版本视为同一基线。')}</p>
      ) : null}
      {!exactSourcePatches && (before?.partial || after.partial) ? (
        <p>{interfaceCopy('按已加载选区核对；未加载区域不代表空白或删除，完整文件保留。')}</p>
      ) : null}
      {!changes.length ? (
        <p>
          {purpose === 'version'
            ? interfaceCopy('结构摘要未显示差异；其他部件或样式仍需结合文件核对。')
            : interfaceCopy(
                '结构摘要未显示差异；可能涉及当前视图未覆盖的部件或样式，请核对后再采纳。'
              )}
        </p>
      ) : null}
      {changes.slice(0, 200).map((change, index) => {
        const formatOnly = change.before === '' && change.after === '';
        const activeSourcePatch = exactSourcePatches && index === activeSourcePatchIndex;
        const activeChange = !stale && change.key === activeChangeKey;
        const navigable = !stale && onNavigate && officeProposalChangeTarget(change.key, before);
        return (
          <section
            className={`office-proposal-change${activeSourcePatch ? ' is-active-source-patch' : ''}${activeChange ? ' is-active-change' : ''}`}
            key={change.key}
          >
            <strong>{change.label}</strong>
            {navigable ? (
              <ControlButton
                htmlType="button"
                className="office-proposal-locate"
                onClick={() => onNavigate(change.key)}
                aria-label={interfaceCopy('定位到{{v0}}', { v0: change.label })}
              >
                {interfaceCopy('定位')}
              </ControlButton>
            ) : null}
            {activeSourcePatch || activeChange ? (
              <span className="office-source-current-marker">
                {activeChange ? interfaceCopy('已定位') : interfaceCopy('当前选择')}
              </span>
            ) : null}
            {!formatOnly && !stale && change.before !== undefined ? (
              <div className="is-before">
                <span>{interfaceCopy('原内容')}</span>
                <pre>{change.before || interfaceCopy('（空）')}</pre>
              </div>
            ) : null}
            {!formatOnly &&
              (change.after !== undefined ? (
                <div className="is-after">
                  <span>{stale ? interfaceCopy('候选内容') : interfaceCopy('修改后')}</span>
                  <pre>{change.after || interfaceCopy('（空）')}</pre>
                </div>
              ) : (
                <small>{interfaceCopy('删除')}</small>
              ))}
            {change.beforeFormat !== undefined || change.afterFormat !== undefined ? (
              <Disclosure className="office-proposal-format" open={formatOnly}>
                <Disclosure.Summary>
                  {formatOnly ? interfaceCopy('格式调整') : interfaceCopy('查看格式')}
                </Disclosure.Summary>
                {!stale && change.beforeFormat !== undefined ? (
                  <div className="is-before">
                    <span>{interfaceCopy('原格式')}</span>
                    <pre>{change.beforeFormat || interfaceCopy('默认格式')}</pre>
                  </div>
                ) : null}
                {change.afterFormat !== undefined ? (
                  <div className="is-after">
                    <span>{stale ? interfaceCopy('候选格式') : interfaceCopy('修改后格式')}</span>
                    <pre>{change.afterFormat || interfaceCopy('默认格式')}</pre>
                  </div>
                ) : null}
              </Disclosure>
            ) : null}
          </section>
        );
      })}
      {changes.length > 200 ? (
        <p>
          {interfaceCopy('共 ')}
          {changes.length}
          {interfaceCopy(' 处结构变化，此处展示前 200 处。')}
        </p>
      ) : null}
    </div>
  );
}
