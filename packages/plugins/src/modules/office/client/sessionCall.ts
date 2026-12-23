import { z } from 'zod';
import { entityIdSchema } from '@keeco/contracts/interaction/identity';
import type { SessionItemView } from '@keeco/contracts';
import {
  record,
  decodeCallValue as decode,
  clip,
  textOf,
  type RecordValue
} from '@keeco/shared/pluginUI/callValues';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { RecordedTool, RecordedToolReceipt } from '@keeco/shared/pluginUI/recordedTool';
import { officeCallFailure } from './callFailure';
import { officeActions } from './officeActions';

const officeEnvelopes = ['office.use', 'session.office', 'plugin.keeco-office'];

type OfficeReceipt = RecordedToolReceipt & { operation: string | undefined };
const decodedReceipts = new WeakMap<
  RecordValue,
  { tool: string; raw: string; receipt: OfficeReceipt }
>();

/** Normalize the two first-party Office transports without changing durable facts. */
function officeCallReceipt(value: unknown): OfficeReceipt | undefined {
  const payload = record(value);
  if (!payload) return;
  const tool = String(payload.tool);
  const envelope = officeEnvelopes.includes(tool);
  const nativeOperation = envelope ? undefined : /^office\.([a-z]+)$/.exec(tool)?.[1];
  if (!envelope && !(nativeOperation && Object.hasOwn(officeActions, nativeOperation))) return;
  // Serialized receipts can include the whole document. Live object receipts may change in place.
  const raw = payload.receipt ?? payload.detail;
  const cached = decodedReceipts.get(payload);
  if (cached && cached.tool === tool && cached.raw === raw) return cached.receipt;
  const receipt = record(decode(raw));
  const rawParameters = record(decode(receipt?.parameters));
  const operation =
    nativeOperation ??
    (typeof rawParameters?.operation === 'string' ? rawParameters.operation : undefined);
  const decodedOutput = decode(receipt?.output);
  const rawOutput = record(decodedOutput);
  const output =
    rawOutput?.isError === true
      ? undefined
      : rawOutput && typeof rawOutput.isError === 'boolean' && Object.hasOwn(rawOutput, 'value')
        ? record(rawOutput.value)
        : decodedOutput;
  const target = (record(decode(rawParameters?.arguments)) ?? rawParameters)?.documentId;
  const file = record(output);
  const result = {
    operation,
    parameters: { ...rawParameters, ...(operation ? { operation } : {}) },
    output,
    document: {
      targetId: typeof target === 'string' ? target : undefined,
      documentId: typeof file?.documentId === 'string' ? file.documentId : undefined,
      name: officeFileName(file)
    }
  };
  if (typeof raw === 'string') decodedReceipts.set(payload, { tool, raw, receipt: result });
  return result;
}

function savedPageLabel(payload: RecordValue) {
  if (payload.tool !== 'office.generatepage' && !officeEnvelopes.includes(String(payload.tool)))
    return;
  const receipt = officeCallReceipt(payload);
  if (receipt?.operation !== 'generatepage') return;
  const metadata = record(record(receipt.output)?.metadata);
  const pageIndex = metadata?.generatedPage;
  const outline = record(metadata?.generation)?.pages;
  if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || !Array.isArray(outline))
    return;
  const page = record(outline[pageIndex - 1]);
  if (page?.status !== 'completed' || typeof page.title !== 'string') return;
  return interfaceCopy('第 {{v0}} 页 · {{v1}}', { v0: pageIndex, v1: page.title });
}

function officeFileVersion(item: SessionItemView) {
  const payload = record(item.payload);
  if (
    item.kind !== 'call' ||
    !['succeeded', 'completed', 'ok'].includes(String(payload?.status).toLowerCase())
  )
    return;
  const office = officeCallReceipt(payload);
  if (!office) return;
  const exported = office.operation === 'export';
  if (
    !exported &&
    ![
      'create',
      'transact',
      'compose',
      'confirm',
      'undo',
      'startgeneration',
      'generatepage',
      'updateoutline'
    ].includes(String(office.operation))
  )
    return;
  const output = record(office.output);
  if (
    (!exported && output?.changed === false) ||
    typeof output?.documentId !== 'string' ||
    !Number.isSafeInteger(output.version) ||
    Number(output.version) < 1 ||
    typeof output.digest !== 'string'
  )
    return;
  const digest = output.digest.replace(/^sha256:/, '');
  if (!/^[a-f0-9]{64}$/.test(digest)) return;
  const name = office.document?.name;
  return {
    resourceId: `document:${output.documentId}`,
    versionRef: `v${output.version}`,
    digest: `sha256:${digest}`,
    // Export identifies an existing version without committing a new document.
    ...(!exported && name && output.documentId
      ? {
          localFile: {
            documentId: output.documentId,
            name,
            ...(typeof output.sizeBytes === 'number' ? { sizeBytes: output.sizeBytes } : {})
          }
        }
      : {})
  };
}
/** Resolve a pending edit's target only from confirmed Office receipts in this
 * session. Document locators remain internal; requested titles are not evidence
 * of an existing file's name. */
function officeTargetName(
  item: SessionItemView,
  items: readonly SessionItemView[]
): string | undefined {
  const payload = record(item.payload);
  const office = officeCallReceipt(payload);
  if (!office) return;
  const documentId = office.document?.targetId;
  if (typeof documentId !== 'string') return;
  return officeDocumentName(documentId, item.sessionId, items);
}
function officeFileName(output: RecordValue | undefined): string | undefined {
  if (typeof output?.sourceName === 'string' && output.sourceName) return output.sourceName;
  if (typeof output?.documentId === 'string' && typeof output.name === 'string') return output.name;
}

/** File name of an Office document from its confirmed receipts in this session. */
function officeDocumentName(
  documentId: string,
  sessionId: string,
  items: readonly SessionItemView[]
): string | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const candidate = items[index];
    if (!candidate || candidate.sessionId !== sessionId || candidate.kind !== 'call') continue;
    const facts = record(candidate.payload);
    if (!['succeeded', 'completed', 'ok'].includes(String(facts?.status).toLowerCase())) continue;
    const output = record(officeCallReceipt(facts)?.output);
    const name = officeFileName(output);
    if (output?.documentId === documentId && name) return name;
  }
}
// These are Office addressing fields, not document content. Preserve prose
// verbatim, including text that happens to discuss an ID or a checksum.
const officeAddressFields = new Set([
  'id',
  'documentId',
  'resourceId',
  'digest',
  'baseDigest',
  'proposalDigest',
  'contentDigest',
  'sha256',
  'versionRef',
  'sourceFileId',
  'fileId',
  'attachmentId',
  'assetId',
  'imageId',
  'imageIndex',
  'blockId',
  'blockIds',
  'afterBlockId',
  'slideId',
  'sheetId',
  'elementId',
  'paragraphId',
  'afterSlideId',
  'sourceSlideId',
  'titleElementId',
  'bodyElementId',
  'clientRef',
  'generationId',
  'proposalId',
  'templateId',
  'revisionId',
  'reviewScopes',
  'reviewAnnotations',
  'tenantId',
  'cordisScope'
]);
function officeContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(officeContent);
  const fields = record(value);
  if (!fields) return value;
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([key]) => !officeAddressFields.has(key))
      .map(([key, entry]) => [key, officeContent(entry)])
  );
}
function officeCommands(value: unknown, language: string): unknown {
  const commands = decode(value);
  if (!Array.isArray(commands)) return value;
  const actions: Record<string, string> = {
    insertParagraph: interfaceCopy('插入段落', {}, language),
    insertTable: interfaceCopy('插入表格', {}, language),
    replaceAllText: interfaceCopy('替换文字', {}, language),
    setTextBody: interfaceCopy('设置正文', {}, language),
    patchSourceRange: interfaceCopy('修改选定文本', {}, language),
    replaceSourceText: interfaceCopy('替换源文本', {}, language),
    replaceText: interfaceCopy('替换文字', {}, language),
    replaceTextRange: interfaceCopy('替换选中文字', {}, language),
    setNotes: interfaceCopy('设置幻灯片备注', {}, language),
    insertSlide: interfaceCopy('新增幻灯片', {}, language),
    duplicateSlide: interfaceCopy('复制幻灯片', {}, language),
    setSlideLayout: interfaceCopy('设置幻灯片版式', {}, language),
    setTextDirection: interfaceCopy('设置文字方向', {}, language),
    setSlideTransition: interfaceCopy('设置幻灯片切换', {}, language),
    setTableCellAnchor: interfaceCopy('设置表格单元格垂直对齐', {}, language),
    setElementStyle: interfaceCopy('设置对象样式', {}, language),
    setParagraphProps: interfaceCopy('设置段落属性', {}, language),
    moveSlide: interfaceCopy('移动幻灯片', {}, language),
    deleteSlide: interfaceCopy('删除幻灯片', {}, language),
    addSheet: interfaceCopy('新增工作表', {}, language),
    renameSheet: interfaceCopy('重命名工作表', {}, language),
    moveSheet: interfaceCopy('移动工作表', {}, language),
    deleteSheet: interfaceCopy('删除工作表', {}, language),
    duplicateSheet: interfaceCopy('复制工作表', {}, language),
    setSheetVisibility: interfaceCopy('工作表可见性', {}, language),
    setSheetTabColor: interfaceCopy('设置工作表标签颜色', {}, language),
    setTableCell: interfaceCopy('写入单元格', {}, language),
    setCellFormula: interfaceCopy('设置单元格公式', {}, language),
    reorderRangeRows: interfaceCopy('排序', {}, language),
    setRangeValues: interfaceCopy('写入单元格区域', {}, language),
    setColumnWidth: interfaceCopy('设置列宽', {}, language),
    setColumnHidden: interfaceCopy('隐藏或显示列', {}, language),
    setRowHeight: interfaceCopy('设置行高', {}, language),
    setDefaultRowHeight: interfaceCopy('设置默认行高', {}, language),
    setDefaultColumnWidth: interfaceCopy('设置默认列宽', {}, language),
    mergeCells: interfaceCopy('合并单元格', {}, language),
    unmergeCells: interfaceCopy('取消合并单元格', {}, language),
    setAutoFilter: interfaceCopy('设置筛选', {}, language),
    freezePanes: interfaceCopy('冻结行列', {}, language),
    insertRows: interfaceCopy('插入行', {}, language),
    insertColumns: interfaceCopy('插入列', {}, language),
    deleteRows: interfaceCopy('删除行', {}, language),
    deleteColumns: interfaceCopy('删除列', {}, language),
    insertCells: interfaceCopy('插入单元格', {}, language),
    setPageOrientation: interfaceCopy('设置页面方向', {}, language),
    setPaperSize: interfaceCopy('设置纸张大小', {}, language),
    setPageScale: interfaceCopy('设置打印缩放', {}, language),
    setPrintArea: interfaceCopy('设置打印区域', {}, language),
    setPrintTitles: interfaceCopy('设置打印标题', {}, language),
    setPageMargins: interfaceCopy('设置页边距', {}, language),
    setPageMarginsHeaderFooter: interfaceCopy('设置页眉页脚边距', {}, language),
    setPrintOptions: interfaceCopy('设置打印选项', {}, language),
    setPageBlackAndWhite: interfaceCopy('设置黑白打印', {}, language),
    setPageCopies: interfaceCopy('设置打印份数', {}, language),
    setPageDraft: interfaceCopy('设置草稿打印', {}, language),
    setPageCellComments: interfaceCopy('设置批注打印方式', {}, language),
    setPageErrors: interfaceCopy('设置错误值打印方式', {}, language),
    setHeaderFooterOddEven: interfaceCopy('设置奇偶页页眉页脚', {}, language),
    setHeaderFooterFirstPage: interfaceCopy('设置首页页眉页脚', {}, language),
    setHeaderFooterScaleWithDoc: interfaceCopy('设置页眉页脚随文档缩放', {}, language),
    setHeaderFooterAlignWithMargins: interfaceCopy('设置页眉页脚对齐页边距', {}, language),
    setSheetPageBreakZoom: interfaceCopy('设置分页预览缩放', {}, language),
    setSheetPageLayoutZoom: interfaceCopy('设置页面布局缩放', {}, language),
    setSheetNormalZoom: interfaceCopy('设置普通视图缩放', {}, language),
    setFirstPageNumber: interfaceCopy('设置起始页码', {}, language),
    setPageOrder: interfaceCopy('设置打印顺序', {}, language),
    setPageFit: interfaceCopy('设置打印页数', {}, language),
    setColumnPageBreak: interfaceCopy('设置列分页符', {}, language),
    setRowPageBreak: interfaceCopy('设置行分页符', {}, language),
    setPrintHeaderFooter: interfaceCopy('设置打印页眉页脚', {}, language),
    setRowHidden: interfaceCopy('隐藏或显示行', {}, language),
    setCellStyle: interfaceCopy('设置单元格样式', {}, language),
    setHyperlink: interfaceCopy('设置超链接', {}, language),
    setFilterColumn: interfaceCopy('设置列筛选', {}, language),
    setDataValidation: interfaceCopy('设置数据验证', {}, language),
    setSheetViewMode: interfaceCopy('设置工作表视图', {}, language),
    setCalcMode: interfaceCopy('设置计算模式', {}, language),
    setSheetGridlines: interfaceCopy('设置网格线', {}, language),
    setShowZeros: interfaceCopy('显示零值', {}, language),
    setShowFormulas: interfaceCopy('显示公式', {}, language),
    setSheetHeaders: interfaceCopy('显示行列标题', {}, language),
    setSheetRightToLeft: interfaceCopy('设置从右到左', {}, language),
    setSheetZoom: interfaceCopy('设置工作表缩放', {}, language),
    setRowOutline: interfaceCopy('设置行分级', {}, language),
    setColumnOutline: interfaceCopy('设置列分级', {}, language),
    setOutlineSummaryBelow: interfaceCopy('设置分级汇总在下方', {}, language),
    setOutlineSummaryRight: interfaceCopy('设置分级汇总在右侧', {}, language),
    setSheetOutlineSymbols: interfaceCopy('显示分级符号', {}, language),
    setSheetRuler: interfaceCopy('显示标尺', {}, language),
    setSheetZoomToFit: interfaceCopy('设置缩放适应窗口', {}, language),
    setSheetWhitespace: interfaceCopy('设置页间空白', {}, language),
    setSheetZeroHeight: interfaceCopy('设置默认行高为零', {}, language),
    setSheetAutoPageBreaks: interfaceCopy('设置自动分页', {}, language),
    insertTableRow: interfaceCopy('插入表格行', {}, language),
    insertTableColumn: interfaceCopy('插入表格列', {}, language),
    deleteTableRow: interfaceCopy('删除表格行', {}, language),
    deleteTableColumn: interfaceCopy('删除表格列', {}, language),
    splitTable: interfaceCopy('拆分表格', {}, language),
    deleteTable: interfaceCopy('删除表格', {}, language),
    convertTableToText: interfaceCopy('表格转换为文本', {}, language),
    insertFootnote: interfaceCopy('插入脚注', {}, language),
    insertEndnote: interfaceCopy('插入尾注', {}, language),
    insertPageNumber: interfaceCopy('插入页码', {}, language),
    removePageNumber: interfaceCopy('移除页码', {}, language),
    insertPageField: interfaceCopy('插入页字段', {}, language),
    insertCaption: interfaceCopy('插入题注', {}, language),
    insertHeaderFooter: interfaceCopy('插入页眉页脚', {}, language),
    setBookmark: interfaceCopy('设置书签', {}, language),
    setTodo: interfaceCopy('设置待办', {}, language),
    setParagraphList: interfaceCopy('设置段落列表', {}, language),
    insertSectionBreak: interfaceCopy('插入分节符', {}, language),
    setTableLayout: interfaceCopy('设置表格布局', {}, language),
    setTableColumnWidth: interfaceCopy('设置表格列宽', {}, language),
    setTableAutofit: interfaceCopy('设置表格自适应', {}, language),
    setTableDefaultCellMargin: interfaceCopy('设置表格单元格边距', {}, language),
    distributeTableColumns: interfaceCopy('平均分布表格列', {}, language),
    insertColumnBreak: interfaceCopy('插入分栏符', {}, language),
    setSlideSize: interfaceCopy('设置幻灯片比例', {}, language),
    setElementOrder: interfaceCopy('调整对象层次', {}, language),
    setTable: interfaceCopy('创建表格', {}, language),
    setTableStyle: interfaceCopy('设置表格样式', {}, language),
    removeTable: interfaceCopy('转换为普通区域', {}, language),
    insertChart: interfaceCopy('插入图表', {}, language),
    moveChart: interfaceCopy('移动图表', {}, language),
    deleteChart: interfaceCopy('删除图表', {}, language),
    setDefinedName: interfaceCopy('设置名称', {}, language),
    deleteDefinedName: interfaceCopy('删除名称', {}, language),
    setRangeStyle: interfaceCopy('设置区域样式', {}, language),
    setConditionalFormat: interfaceCopy('设置条件格式', {}, language),
    setTableCellStyle: interfaceCopy('设置表格单元格样式', {}, language),
    setTableShading: interfaceCopy('设置表格底纹', {}, language),
    setTableRowStyle: interfaceCopy('设置表格行样式', {}, language),
    setTableBorders: interfaceCopy('设置表格边框', {}, language),
    setTableWidth: interfaceCopy('设置表格宽度', {}, language),
    setParagraphStyle: interfaceCopy('设置段落样式', {}, language),
    setRunStyle: interfaceCopy('设置文字样式', {}, language),
    setRuby: interfaceCopy('设置拼音指南', {}, language),
    setTextSegment: interfaceCopy('替换文字片段', {}, language),
    splitParagraph: interfaceCopy('拆分段落', {}, language),
    deleteParagraph: interfaceCopy('删除段落', {}, language),
    deleteParagraphRange: interfaceCopy('删除文字区间', {}, language),
    replaceParagraphRange: interfaceCopy('替换文字区间', {}, language),
    updateTableOfContents: interfaceCopy('更新目录', {}, language),
    insertTableOfContents: interfaceCopy('插入目录', {}, language),
    setDocumentBackground: interfaceCopy('设置文档背景', {}, language),
    insertShape: interfaceCopy('插入形状', {}, language),
    insertTextBox: interfaceCopy('插入文本框', {}, language),
    setPageLayout: interfaceCopy('设置页面布局', {}, language),
    setSoftBreak: interfaceCopy('设置软换行', {}, language),
    setTextRangeStyle: interfaceCopy('设置文字区间样式', {}, language),
    insertImage: interfaceCopy('插入图片', {}, language),
    replaceImage: interfaceCopy('替换图片', {}, language),
    setImageProperties: interfaceCopy('设置图片属性', {}, language),
    deleteImage: interfaceCopy('删除图片', {}, language),
    setChartData: interfaceCopy('设置图表数据', {}, language),
    setTransform: interfaceCopy('调整对象位置尺寸', {}, language),
    setPictureLum: interfaceCopy('调整图片亮度对比度', {}, language),
    setShapePreset: interfaceCopy('更改形状', {}, language),
    setPictureTransparency: interfaceCopy('设置图片透明度', {}, language),
    setPictureGrayscale: interfaceCopy('设置图片灰度', {}, language),
    duplicateElement: interfaceCopy('复制对象', {}, language),
    setTableRowHeight: interfaceCopy('设置表格行高', {}, language),
    setTableCellFill: interfaceCopy('设置单元格填充', {}, language),
    setElementHyperlink: interfaceCopy('设置对象超链接', {}, language),
    setPictureCrop: interfaceCopy('裁剪图片', {}, language),
    setTextColumns: interfaceCopy('设置文字分栏', {}, language),
    applyTheme: interfaceCopy('应用主题', {}, language),
    insertDrawing: interfaceCopy('插入图形', {}, language),
    deleteElement: interfaceCopy('删除对象', {}, language),
    groupElements: interfaceCopy('组合对象', {}, language),
    ungroupElement: interfaceCopy('取消组合', {}, language),
    setThemeColors: interfaceCopy('设置主题颜色', {}, language),
    setThemeFonts: interfaceCopy('设置主题字体', {}, language),
    setMasterBackground: interfaceCopy('设置母版背景', {}, language),
    setSlideHidden: interfaceCopy('隐藏或显示幻灯片', {}, language),
    setSlideBackground: interfaceCopy('设置幻灯片背景', {}, language),
    setSlideFooter: interfaceCopy('设置幻灯片页脚', {}, language),
    setSlideNumber: interfaceCopy('设置幻灯片编号', {}, language),
    setBrandMark: interfaceCopy('设置品牌标识', {}, language),
    rearrangeTheme: interfaceCopy('调整主题配色', {}, language),
    convertLegacy: interfaceCopy('转换旧版文档', {}, language),
    addPdfNote: interfaceCopy('添加 PDF 批注', {}, language),
    setPdfNote: interfaceCopy('修改 PDF 批注', {}, language),
    removePdfNote: interfaceCopy('删除 PDF 批注', {}, language),
    rotatePdfPage: interfaceCopy('旋转 PDF 页面', {}, language),
    deletePdfPage: interfaceCopy('删除 PDF 页面', {}, language),
    insertPdfPage: interfaceCopy('插入 PDF 空白页', {}, language)
  };
  const fields: Record<string, string> = {
    type: '操作',
    text: '正文',
    find: '查找文字',
    replacement: '替换为',
    expectedMatches: '预期匹配数量',
    expectedText: '原文',
    startCharacter: '起始字符位置',
    endCharacter: '结束字符位置',
    rows: '行数',
    columns: '列数',
    style: '样式',
    format: '格式',
    layout: '版式',
    name: '名称',
    title: '标题',
    paragraphs: '段落',
    runs: '文字片段',
    bullets: '要点',
    stylePolicy: '样式处理',
    cell: '单元格',
    range: '单元格区域',
    value: '内容',
    values: '内容',
    number: '数值',
    formula: '公式',
    parseFormulas: '识别公式',
    column: '列',
    row: '行',
    cells: '单元格',
    heightEmu: '行高',
    widthEmu: '列宽',
    requirePlaceholder: '使用占位符',
    width: '宽度',
    height: '高度',
    enabled: '启用',
    frozenRows: '冻结行数',
    frozenColumns: '冻结列数',
    toIndex: '目标位置',
    visibility: '可见性',
    color: '颜色',
    atRow: '起始行',
    atCol: '起始列',
    count: '数量',
    shift: '移动方向',
    orientation: '页面方向',
    paperSize: '纸张大小',
    scale: '缩放比例',
    hidden: '隐藏',
    bold: '加粗',
    fontSizePt: '字号',
    url: '链接地址',
    colId: '列偏移',
    kind: '验证类型',
    operator: '比较方式',
    value1: '值1',
    value2: '值2',
    mode: '模式',
    show: '显示',
    rightToLeft: '从右到左',
    zoomScale: '缩放比例',
    level: '级别',
    summaryBelow: '汇总在下方',
    summaryRight: '汇总在右侧',
    fit: '适应窗口',
    hide: '隐藏',
    zeroHeight: '行高为零',
    autoPageBreaks: '自动分页',
    atColumn: '起始列',
    separator: '分隔符',
    target: '目标',
    alt: '替代文字',
    link: '内部链接',
    source: '来源',
    at: '位置',
    label: '题注标签',
    start: '起始位置',
    present: '存在',
    checked: '已完成',
    restart: '重新编号',
    breakType: '分节类型',
    align: '对齐',
    indentPt: '缩进',
    widthPt: '宽度',
    heightPt: '高度',
    autofit: '自适应',
    topPt: '上边距',
    leftPt: '左边距',
    bottomPt: '下边距',
    rightPt: '右边距',
    preset: '预设',
    header: '页眉',
    footer: '页脚',
    gridLines: '打印网格线',
    headings: '打印行列标题',
    horizontalCentered: '水平居中',
    verticalCentered: '垂直居中',
    leftToRight: '从左到右',
    blackAndWhite: '黑白打印',
    copies: '份数',
    draft: '草稿质量',
    cellComments: '批注',
    errors: '错误值',
    differentOddEven: '奇偶页不同',
    differentFirst: '首页不同',
    scaleWithDoc: '随文档缩放',
    alignWithMargins: '对齐页边距',
    zoom: '缩放比例',
    firstPageNumber: '起始页码',
    order: '打印顺序',
    tableName: '表格名称',
    styleName: '表格样式',
    styleId: '表格样式',
    theme: '主题',
    variant: '配色',
    sharePlaceholder: '共享占位符',
    totalsRow: '汇总行',
    chartType: '图表类型',
    showValues: '显示数值',
    chartId: '图表标识',
    deltaX: '水平位移',
    deltaY: '垂直位移',
    refersTo: '引用位置',
    italic: '斜体',
    underline: '下划线',
    doubleUnderline: '双下划线',
    strike: '删除线',
    vertAlign: '上下标',
    wrapText: '自动换行',
    fontName: '字体',
    textColor: '文字颜色',
    fillColor: '填充颜色',
    fillPattern: '填充图案',
    fillTransparency: '填充透明度',
    lineColor: '线条颜色',
    lineWidthPt: '线条宽度',
    lineStartArrow: '起点箭头',
    lineEndArrow: '终点箭头',
    lineTransparency: '线条透明度',
    glow: '发光',
    highlightColor: '高亮颜色',
    characterSpacingPt: '字间距',
    baseline: '基线偏移',
    softEdgePt: '柔化边缘',
    textInsets: '文字内边距',
    firstRow: '首行特殊格式',
    lastRow: '末行特殊格式',
    firstColumn: '首列特殊格式',
    lastColumn: '末列特殊格式',
    bandColumn: '镶边列',
    bandRow: '镶边行',
    majorLatin: '标题西文字体',
    majorEa: '标题中文字体',
    minorLatin: '正文西文字体',
    minorEa: '正文中文字体',
    showLegend: '显示图例',
    highlightCategory: '突出分类',
    categories: '分类',
    series: '数据系列',
    colors: '颜色',
    layers: '图层',
    vertical: '垂直对齐',
    textRotation: '文字旋转',
    indent: '缩进',
    shrinkToFit: '缩小填充',
    readingOrder: '阅读顺序',
    locked: '锁定',
    formulaHidden: '隐藏公式',
    border: '边框',
    diagonalBorder: '对角线',
    numberFormat: '数字格式',
    rule: '规则',
    fill: '填充',
    expression: '公式条件',
    background: '背景',
    verticalAlign: '垂直对齐',
    horizontalAlign: '水平对齐',
    hideMark: '隐藏标记',
    fitText: '适应文字',
    noWrap: '不换行',
    cellMarginPt: '单元格边距',
    textDirection: '文字方向',
    direction: '文字方向',
    effect: '切换效果',
    durationMs: '时长',
    anchor: '垂直对齐',
    lineDash: '线型',
    textAnchor: '文字锚点',
    autoFit: '自动调整',
    xEmu: '水平位置',
    yEmu: '垂直位置',
    cxEmu: '宽度',
    cyEmu: '高度',
    rotationDeg: '旋转角度',
    flipH: '水平翻转',
    flipV: '垂直翻转',
    brightness: '亮度',
    contrast: '对比度',
    transparency: '透明度',
    grayscale: '灰度',
    spacingEmu: '间距',
    crop: '裁剪',
    left: '左',
    top: '上',
    right: '右',
    bottom: '下',
    size: '比例',
    bullet: '项目符号',
    bulletChar: '符号字符',
    bulletColor: '符号颜色',
    bulletNumberType: '编号类型',
    sourceRow: '源行',
    sourceColumn: '源列',
    sourceRows: '源行',
    allowOverflow: '允许溢出',
    offset: '偏移',
    action: '换行操作',
    startScalar: '起始位置',
    endScalar: '结束位置',
    indentLevel: '缩进级别',
    repeatHeader: '重复标题行',
    cantSplit: '禁止跨页',
    rowHeightPt: '行高',
    heightRule: '高度规则',
    percent: '百分比',
    lineSpacingPercent: '行距比例',
    lineSpacingPt: '行距',
    lineSpacingRule: '行距规则',
    spaceBeforePt: '段前距',
    spaceAfterPt: '段后距',
    firstLineChars: '首行缩进字符',
    leftChars: '左缩进字符',
    rightChars: '右缩进字符',
    hangingChars: '悬挂缩进字符',
    keepNext: '与下段同页',
    keepLines: '段中不分页',
    widowControl: '孤行控制',
    pageBreakBefore: '段前分页',
    contextualSpacing: '上下文间距',
    snapToGrid: '对齐网格',
    autoSpaceDE: '中英文自动间距',
    autoSpaceDN: '中数字自动间距',
    overflowPunct: '标点溢出',
    wordWrap: '允许西文换行',
    suppressAutoHyphens: '禁止自动断字',
    suppressLineNumbers: '禁止行号',
    kinsoku: '禁则控制',
    topLinePunct: '顶格标点',
    adjustRightInd: '调整右缩进',
    textAlignment: '文字对齐',
    outlineLevel: '大纲级别',
    paragraphShading: '段落底纹',
    mirrorIndents: '镜像缩进',
    spaceBeforeLines: '段前距（行）',
    spaceAfterLines: '段后距（行）',
    borderColor: '边框颜色',
    tabStops: '制表位',
    posPt: '位置',
    leader: '前导符',
    charSpacingPt: '字间距',
    underlineColor: '下划线颜色',
    doubleStrike: '双删除线',
    highlight: '突出显示',
    shading: '底纹',
    characterBorder: '字符边框',
    emphasisMark: '着重号',
    outline: '空心字',
    shadow: '阴影',
    emboss: '阳文',
    imprint: '阴文',
    positionPt: '位置',
    kerningPt: '字距调整',
    noProof: '不检查拼写',
    rtl: '从右到左',
    webHidden: '网页隐藏',
    caps: '全部大写',
    smallCaps: '小型大写',
    specVanish: '隐藏',
    complexScript: '复杂文本',
    clearFormatting: '清除格式',
    fontLatin: '西文字体',
    fontEa: '中文字体',
    characterScale: '字符缩放',
    rubyText: '拼音',
    segmentIndex: '片段序号',
    nextStyle: '下一段样式',
    ranges: '文本区间',
    end: '结束位置',
    position: '插入位置',
    maxLevel: '标题级别',
    pageLayout: '页面布局',
    pageSize: '纸张大小',
    marginTopPt: '上边距',
    marginBottomPt: '下边距',
    marginLeftPt: '左边距',
    marginRightPt: '右边距',
    headerDistancePt: '页眉距离',
    footerDistancePt: '页脚距离',
    gutterPt: '装订线',
    mirrorMargins: '镜像页边距',
    lineGridPt: '行网格',
    columnSpacePt: '分栏间距',
    pageNumberFormat: '页码格式',
    pageNumberStart: '起始页码',
    lineNumbers: '行号',
    lineNumberRestart: '行号重新编号',
    pageBorder: '页面边框',
    pageVerticalAlign: '页面垂直对齐',
    differentFirstPage: '首页不同',
    page: '页码',
    degrees: '旋转角度',
    annotationId: '批注标识',
    clientRef: '批注引用',
    xPt: '横坐标',
    yPt: '纵坐标'
  };
  const valueLabels: Record<string, Record<string, string>> = {
    shift: {
      right: interfaceCopy('右移', {}, language),
      down: interfaceCopy('下移', {}, language)
    },
    orientation: {
      portrait: interfaceCopy('纵向', {}, language),
      landscape: interfaceCopy('横向', {}, language)
    },
    kind: {
      list: interfaceCopy('下拉列表', {}, language),
      listSource: interfaceCopy('列表来源', {}, language),
      none: interfaceCopy('无', {}, language),
      whole: interfaceCopy('整数', {}, language),
      decimal: interfaceCopy('小数', {}, language)
    },
    operator: {
      between: interfaceCopy('介于', {}, language),
      notBetween: interfaceCopy('不介于', {}, language),
      greaterThan: interfaceCopy('大于', {}, language),
      lessThan: interfaceCopy('小于', {}, language),
      greaterThanOrEqual: interfaceCopy('大于等于', {}, language),
      lessThanOrEqual: interfaceCopy('小于等于', {}, language),
      equal: interfaceCopy('等于', {}, language),
      notEqual: interfaceCopy('不等于', {}, language)
    },
    mode: {
      normal: interfaceCopy('普通', {}, language),
      pageLayout: interfaceCopy('页面布局', {}, language),
      pageBreakPreview: interfaceCopy('分页预览', {}, language),
      auto: interfaceCopy('自动', {}, language),
      manual: interfaceCopy('手动', {}, language),
      full: interfaceCopy('通栏', {}, language)
    },
    target: {
      header: interfaceCopy('页眉', {}, language),
      footer: interfaceCopy('页脚', {}, language)
    },
    breakType: {
      nextPage: interfaceCopy('下一页', {}, language),
      continuous: interfaceCopy('连续', {}, language),
      evenPage: interfaceCopy('偶数页', {}, language),
      oddPage: interfaceCopy('奇数页', {}, language)
    },
    preset: {
      normal: interfaceCopy('常规', {}, language),
      narrow: interfaceCopy('窄', {}, language),
      wide: interfaceCopy('宽', {}, language),
      duplicate: interfaceCopy('重复值', {}, language),
      unique: interfaceCopy('唯一值', {}, language),
      rect: interfaceCopy('矩形', {}, language),
      roundRect: interfaceCopy('圆角矩形', {}, language),
      ellipse: interfaceCopy('椭圆', {}, language),
      diamond: interfaceCopy('菱形', {}, language),
      triangle: interfaceCopy('三角形', {}, language),
      hexagon: interfaceCopy('六边形', {}, language),
      chevron: interfaceCopy('折角箭头', {}, language),
      rightArrow: interfaceCopy('右箭头', {}, language),
      snip1Rect: interfaceCopy('单角剪裁矩形', {}, language),
      snip2SameRect: interfaceCopy('同侧双角剪裁矩形', {}, language),
      snip2DiagRect: interfaceCopy('对角双角剪裁矩形', {}, language),
      snipRoundRect: interfaceCopy('圆角剪裁矩形', {}, language),
      round1Rect: interfaceCopy('单角圆角矩形', {}, language),
      round2SameRect: interfaceCopy('同侧双角圆角矩形', {}, language),
      round2DiagRect: interfaceCopy('对角双角圆角矩形', {}, language),
      rtTriangle: interfaceCopy('直角三角形', {}, language),
      parallelogram: interfaceCopy('平行四边形', {}, language),
      trapezoid: interfaceCopy('梯形', {}, language),
      pentagon: interfaceCopy('五边形', {}, language),
      octagon: interfaceCopy('八边形', {}, language),
      decagon: interfaceCopy('十边形', {}, language),
      dodecagon: interfaceCopy('十二边形', {}, language),
      pie: interfaceCopy('饼形', {}, language),
      chord: interfaceCopy('弦形', {}, language),
      teardrop: interfaceCopy('水滴形', {}, language),
      frame: interfaceCopy('框形', {}, language),
      halfFrame: interfaceCopy('半框', {}, language),
      corner: interfaceCopy('角形', {}, language),
      plaque: interfaceCopy('铭牌', {}, language),
      cube: interfaceCopy('立方体', {}, language),
      bevel: interfaceCopy('斜面', {}, language),
      donut: interfaceCopy('圆环', {}, language),
      noSmoking: interfaceCopy('禁止符号', {}, language),
      blockArc: interfaceCopy('块弧', {}, language),
      foldedCorner: interfaceCopy('折角', {}, language),
      smileyFace: interfaceCopy('笑脸', {}, language),
      heart: interfaceCopy('心形', {}, language),
      lightningBolt: interfaceCopy('闪电', {}, language),
      sun: interfaceCopy('太阳', {}, language),
      moon: interfaceCopy('月亮', {}, language),
      bracketPair: interfaceCopy('括号对', {}, language),
      bracePair: interfaceCopy('大括号对', {}, language),
      leftBracket: interfaceCopy('左括号', {}, language),
      rightBracket: interfaceCopy('右括号', {}, language),
      leftBrace: interfaceCopy('左大括号', {}, language),
      rightBrace: interfaceCopy('右大括号', {}, language),
      leftArrow: interfaceCopy('左箭头', {}, language),
      upArrow: interfaceCopy('上箭头', {}, language),
      downArrow: interfaceCopy('下箭头', {}, language),
      homePlate: interfaceCopy('本垒形', {}, language),
      mathPlus: interfaceCopy('加号', {}, language),
      mathMinus: interfaceCopy('减号', {}, language),
      mathMultiply: interfaceCopy('乘号', {}, language),
      mathDivide: interfaceCopy('除号', {}, language),
      mathEqual: interfaceCopy('等号', {}, language),
      flowChartProcess: interfaceCopy('流程：处理', {}, language),
      flowChartAlternateProcess: interfaceCopy('流程：可选处理', {}, language),
      flowChartDecision: interfaceCopy('流程：决策', {}, language),
      flowChartPredefinedProcess: interfaceCopy('流程：预定义处理', {}, language),
      flowChartDocument: interfaceCopy('流程：文档', {}, language),
      flowChartTerminator: interfaceCopy('流程：终结', {}, language),
      flowChartConnector: interfaceCopy('流程：连接符', {}, language),
      ribbon2: interfaceCopy('双卷带', {}, language),
      ribbon: interfaceCopy('卷带', {}, language),
      wave: interfaceCopy('波浪', {}, language),
      doubleWave: interfaceCopy('双波浪', {}, language),
      wedgeRectCallout: interfaceCopy('矩形标注', {}, language),
      wedgeRoundRectCallout: interfaceCopy('圆角矩形标注', {}, language),
      wedgeEllipseCallout: interfaceCopy('椭圆标注', {}, language),
      cloudCallout: interfaceCopy('云形标注', {}, language),
      star4: interfaceCopy('四角星', {}, language),
      star5: interfaceCopy('五角星', {}, language),
      star6: interfaceCopy('六角星', {}, language),
      star8: interfaceCopy('八角星', {}, language),
      star10: interfaceCopy('十角星', {}, language),
      star12: interfaceCopy('十二角星', {}, language),
      star16: interfaceCopy('十六角星', {}, language),
      star24: interfaceCopy('二十四角星', {}, language),
      star32: interfaceCopy('三十二角星', {}, language),
      irregularSeal1: interfaceCopy('爆炸形1', {}, language),
      irregularSeal2: interfaceCopy('爆炸形2', {}, language),
      plus: interfaceCopy('十字形', {}, language),
      can: interfaceCopy('圆柱', {}, language),
      cloud: interfaceCopy('云形', {}, language),
      actionButtonHome: interfaceCopy('动作按钮：主页', {}, language),
      actionButtonHelp: interfaceCopy('动作按钮：帮助', {}, language),
      line: interfaceCopy('直线', {}, language),
      path: interfaceCopy('路径', {}, language),
      text: interfaceCopy('文本框', {}, language)
    },
    cellComments: {
      none: interfaceCopy('无', {}, language),
      asDisplayed: interfaceCopy('按显示', {}, language),
      atEnd: interfaceCopy('在末尾', {}, language)
    },
    errors: {
      displayed: interfaceCopy('显示', {}, language),
      blank: interfaceCopy('空白', {}, language),
      dash: interfaceCopy('显示为 --', {}, language)
    },
    order: {
      downThenOver: interfaceCopy('先向下后向右', {}, language),
      overThenDown: interfaceCopy('先向右后向下', {}, language),
      front: interfaceCopy('置于顶层', {}, language),
      back: interfaceCopy('置于底层', {}, language),
      forward: interfaceCopy('上移一层', {}, language),
      backward: interfaceCopy('下移一层', {}, language)
    },
    chartType: {
      column: interfaceCopy('柱形图', {}, language),
      bar: interfaceCopy('条形图', {}, language),
      line: interfaceCopy('折线图', {}, language),
      area: interfaceCopy('面积图', {}, language),
      pie: interfaceCopy('饼图', {}, language),
      doughnut: interfaceCopy('圆环图', {}, language)
    },
    verticalAlign: {
      top: interfaceCopy('顶端对齐', {}, language),
      center: interfaceCopy('居中', {}, language),
      bottom: interfaceCopy('底端对齐', {}, language),
      baseline: interfaceCopy('基线', {}, language),
      superscript: interfaceCopy('上标', {}, language),
      subscript: interfaceCopy('下标', {}, language)
    },
    horizontalAlign: {
      left: interfaceCopy('左对齐', {}, language),
      center: interfaceCopy('居中', {}, language),
      right: interfaceCopy('右对齐', {}, language)
    },
    textDirection: {
      lrTb: interfaceCopy('从左到右', {}, language),
      tbRl: interfaceCopy('从上到下（右）', {}, language),
      btLr: interfaceCopy('从下到上', {}, language)
    },
    direction: {
      horz: interfaceCopy('横排', {}, language),
      vert: interfaceCopy('竖排', {}, language),
      vert270: interfaceCopy('竖排（逆时针）', {}, language),
      eaVert: interfaceCopy('东亚竖排', {}, language)
    },
    size: {
      standard: interfaceCopy('标准', {}, language),
      widescreen: interfaceCopy('宽屏', {}, language)
    },
    fit: {
      cover: interfaceCopy('填充', {}, language),
      contain: interfaceCopy('完整显示', {}, language)
    },
    color: {
      transparent: interfaceCopy('透明', {}, language),
      inherit: interfaceCopy('跟随母版', {}, language),
      none: interfaceCopy('无', {}, language)
    },
    rule: {
      none: interfaceCopy('无', {}, language)
    },
    paperSize: {
      A4: interfaceCopy('A4', {}, language),
      A3: interfaceCopy('A3', {}, language),
      A5: interfaceCopy('A5', {}, language),
      Letter: interfaceCopy('信纸', {}, language),
      Legal: interfaceCopy('法律文书', {}, language)
    },
    pageSize: {
      A4: interfaceCopy('A4', {}, language),
      Letter: interfaceCopy('信纸', {}, language)
    },
    effect: {
      none: interfaceCopy('无', {}, language),
      fade: interfaceCopy('淡入淡出', {}, language),
      push: interfaceCopy('推入', {}, language),
      wipe: interfaceCopy('擦除', {}, language),
      cover: interfaceCopy('覆盖', {}, language),
      zoom: interfaceCopy('缩放', {}, language),
      flip: interfaceCopy('翻转', {}, language),
      cut: interfaceCopy('切换', {}, language)
    },
    anchor: {
      top: interfaceCopy('顶端对齐', {}, language),
      center: interfaceCopy('居中', {}, language),
      bottom: interfaceCopy('底端对齐', {}, language)
    },
    textAnchor: {
      top: interfaceCopy('顶端对齐', {}, language),
      center: interfaceCopy('居中', {}, language),
      bottom: interfaceCopy('底端对齐', {}, language)
    },
    autoFit: {
      none: interfaceCopy('不调整', {}, language),
      shrinkText: interfaceCopy('缩小文字', {}, language),
      resizeShape: interfaceCopy('调整形状', {}, language)
    },
    lineDash: {
      solid: interfaceCopy('实线', {}, language),
      dash: interfaceCopy('虚线', {}, language),
      dot: interfaceCopy('点线', {}, language),
      sysDash: interfaceCopy('系统虚线', {}, language),
      sysDot: interfaceCopy('系统点线', {}, language),
      sysDashDot: interfaceCopy('系统点划线', {}, language),
      sysDashDotDot: interfaceCopy('系统双点划线', {}, language),
      lgDash: interfaceCopy('长虚线', {}, language),
      lgDashDot: interfaceCopy('长点划线', {}, language),
      lgDashDotDot: interfaceCopy('长双点划线', {}, language)
    },
    bullet: {
      none: interfaceCopy('无', {}, language),
      char: interfaceCopy('字符', {}, language),
      number: interfaceCopy('数字', {}, language)
    },
    action: {
      insert: interfaceCopy('插入', {}, language),
      remove: interfaceCopy('移除', {}, language)
    },
    theme: {
      briefing: interfaceCopy('商务汇报', {}, language),
      launch: interfaceCopy('科技发布', {}, language),
      defense: interfaceCopy('学术答辩', {}, language),
      civic: interfaceCopy('政务', {}, language),
      studio: interfaceCopy('创意', {}, language),
      plain: interfaceCopy('极简', {}, language),
      business: interfaceCopy('简约商务', {}, language),
      training: interfaceCopy('培训讲义', {}, language),
      report: interfaceCopy('项目汇报', {}, language),
      tech: interfaceCopy('科技紫', {}, language),
      vibrant: interfaceCopy('活力暖橙', {}, language),
      finance: interfaceCopy('稳健墨绿', {}, language),
      government: interfaceCopy('政务庄重', {}, language),
      medical: interfaceCopy('医疗健康', {}, language),
      education: interfaceCopy('教育学堂', {}, language),
      legal: interfaceCopy('法务严谨', {}, language),
      industrial: interfaceCopy('智能制造', {}, language),
      luxury: interfaceCopy('轻奢雅金', {}, language)
    },
    variant: {
      default: interfaceCopy('默认', {}, language),
      business: interfaceCopy('简约商务', {}, language),
      training: interfaceCopy('培训讲义', {}, language),
      report: interfaceCopy('项目汇报', {}, language),
      tech: interfaceCopy('科技紫', {}, language),
      vibrant: interfaceCopy('活力暖橙', {}, language),
      finance: interfaceCopy('稳健墨绿', {}, language),
      government: interfaceCopy('政务庄重', {}, language),
      medical: interfaceCopy('医疗健康', {}, language),
      education: interfaceCopy('教育学堂', {}, language),
      legal: interfaceCopy('法务严谨', {}, language),
      industrial: interfaceCopy('智能制造', {}, language),
      luxury: interfaceCopy('轻奢雅金', {}, language)
    },
    bulletNumberType: {
      arabicPeriod: interfaceCopy('阿拉伯数字加句点', {}, language),
      alphaLcPeriod: interfaceCopy('小写字母加句点', {}, language),
      alphaUcPeriod: interfaceCopy('大写字母加句点', {}, language),
      romanLcPeriod: interfaceCopy('小写罗马数字加句点', {}, language),
      romanUcPeriod: interfaceCopy('大写罗马数字加句点', {}, language)
    },
    heightRule: {
      auto: interfaceCopy('自动', {}, language),
      atLeast: interfaceCopy('最小值', {}, language),
      exact: interfaceCopy('固定值', {}, language)
    },
    border: {
      box: interfaceCopy('全部边框', {}, language),
      outer: interfaceCopy('外侧边框', {}, language),
      horizontal: interfaceCopy('水平线', {}, language),
      none: interfaceCopy('无边框', {}, language),
      '': interfaceCopy('无边框', {}, language),
      thin: interfaceCopy('细线', {}, language),
      medium: interfaceCopy('中等线', {}, language),
      thick: interfaceCopy('粗线', {}, language),
      dashed: interfaceCopy('虚线', {}, language),
      dotted: interfaceCopy('点线', {}, language),
      double: interfaceCopy('双线', {}, language)
    },
    align: {
      left: interfaceCopy('左对齐', {}, language),
      center: interfaceCopy('居中', {}, language),
      right: interfaceCopy('右对齐', {}, language),
      justify: interfaceCopy('两端对齐', {}, language),
      distribute: interfaceCopy('分散对齐', {}, language),
      decimal: interfaceCopy('小数点对齐', {}, language),
      bar: interfaceCopy('竖线', {}, language)
    },
    leader: {
      dot: interfaceCopy('点', {}, language),
      hyphen: interfaceCopy('短横线', {}, language),
      underscore: interfaceCopy('下划线', {}, language)
    },
    textAlignment: {
      auto: interfaceCopy('自动', {}, language),
      top: interfaceCopy('顶端', {}, language),
      center: interfaceCopy('居中', {}, language),
      baseline: interfaceCopy('基线', {}, language),
      bottom: interfaceCopy('底端', {}, language)
    },
    lineSpacingRule: {
      exact: interfaceCopy('固定值', {}, language),
      atLeast: interfaceCopy('最小值', {}, language)
    },
    underline: {
      single: interfaceCopy('单实线', {}, language),
      double: interfaceCopy('双线', {}, language),
      thick: interfaceCopy('粗线', {}, language),
      dotted: interfaceCopy('点线', {}, language),
      dashed: interfaceCopy('虚线', {}, language),
      dotDash: interfaceCopy('点划线', {}, language),
      dotDotDash: interfaceCopy('双点划线', {}, language),
      wave: interfaceCopy('波浪线', {}, language)
    },
    pageNumberFormat: {
      decimal: interfaceCopy('阿拉伯数字', {}, language),
      upperRoman: interfaceCopy('大写罗马数字', {}, language),
      lowerRoman: interfaceCopy('小写罗马数字', {}, language),
      upperLetter: interfaceCopy('大写字母', {}, language),
      lowerLetter: interfaceCopy('小写字母', {}, language)
    },
    lineNumberRestart: {
      newPage: interfaceCopy('每页重新编号', {}, language),
      newSection: interfaceCopy('每节重新编号', {}, language),
      continuous: interfaceCopy('连续编号', {}, language)
    },
    format: {
      bullet: interfaceCopy('项目符号', {}, language),
      decimal: interfaceCopy('阿拉伯数字', {}, language),
      decimalZero: interfaceCopy('带前导零数字', {}, language),
      lowerLetter: interfaceCopy('小写字母', {}, language),
      upperLetter: interfaceCopy('大写字母', {}, language),
      lowerRoman: interfaceCopy('小写罗马数字', {}, language),
      upperRoman: interfaceCopy('大写罗马数字', {}, language),
      chineseCounting: interfaceCopy('中文数字', {}, language),
      chineseCountingThousand: interfaceCopy('中文数字（千）', {}, language),
      none: interfaceCopy('无', {}, language)
    },
    layout: {
      cover: interfaceCopy('封面', {}, language),
      hero: interfaceCopy('主题陈述', {}, language),
      agenda: interfaceCopy('目录', {}, language),
      bullets: interfaceCopy('标题与要点', {}, language),
      columns: interfaceCopy('双栏内容', {}, language),
      comparison: interfaceCopy('对比', {}, language),
      picture: interfaceCopy('图片', {}, language),
      data: interfaceCopy('数据', {}, language),
      steps: interfaceCopy('步骤', {}, language),
      'case-study': interfaceCopy('案例对照', {}, language),
      decision: interfaceCopy('决策与下一步', {}, language),
      exhibit: interfaceCopy('图文证据', {}, language),
      architecture: interfaceCopy('分层架构', {}, language),
      pipeline: interfaceCopy('输入到交付', {}, language),
      figure: interfaceCopy('单个数字', {}, language),
      canvas: interfaceCopy('自由画布', {}, language),
      swimlane: interfaceCopy('跨角色泳道', {}, language),
      cycle: interfaceCopy('反馈循环', {}, language),
      branch: interfaceCopy('条件分支', {}, language),
      timeline: interfaceCopy('时间线', {}, language),
      metrics: interfaceCopy('关键指标', {}, language),
      matrix: interfaceCopy('矩阵', {}, language),
      dashboard: interfaceCopy('数据概览', {}, language),
      section: interfaceCopy('章节页', {}, language),
      quote: interfaceCopy('引用', {}, language),
      table: interfaceCopy('数据表', {}, language),
      end: interfaceCopy('结束页', {}, language)
    },
    pageVerticalAlign: {
      top: interfaceCopy('顶端', {}, language),
      center: interfaceCopy('居中', {}, language),
      bottom: interfaceCopy('底端', {}, language),
      both: interfaceCopy('两端', {}, language)
    },
    visibility: {
      visible: interfaceCopy('显示', {}, language),
      hidden: interfaceCopy('隐藏', {}, language)
    },
    pageBorder: {
      box: interfaceCopy('方框', {}, language),
      none: interfaceCopy('无', {}, language)
    },
    vertAlign: {
      superscript: interfaceCopy('上标', {}, language),
      subscript: interfaceCopy('下标', {}, language),
      baseline: interfaceCopy('基线', {}, language)
    },
    diagonalBorder: {
      up: interfaceCopy('向上', {}, language),
      down: interfaceCopy('向下', {}, language),
      both: interfaceCopy('双向', {}, language),
      none: interfaceCopy('无', {}, language)
    },
    separator: {
      tab: interfaceCopy('制表符', {}, language),
      comma: interfaceCopy('逗号', {}, language),
      paragraph: interfaceCopy('段落标记', {}, language)
    },
    fillPattern: {
      solid: interfaceCopy('纯色填充', {}, language),
      none: interfaceCopy('无填充', {}, language),
      gray125: interfaceCopy('12.5% 灰', {}, language),
      gray0625: interfaceCopy('6.25% 灰', {}, language),
      lightGray: interfaceCopy('浅灰', {}, language),
      mediumGray: interfaceCopy('中灰', {}, language),
      darkGray: interfaceCopy('深灰', {}, language),
      lightUp: interfaceCopy('浅斜线上', {}, language),
      lightDown: interfaceCopy('浅斜线下', {}, language),
      lightHorizontal: interfaceCopy('浅横线', {}, language),
      lightVertical: interfaceCopy('浅竖线', {}, language),
      lightTrellis: interfaceCopy('浅网格', {}, language),
      darkUp: interfaceCopy('深斜线上', {}, language),
      darkDown: interfaceCopy('深斜线下', {}, language),
      darkHorizontal: interfaceCopy('深横线', {}, language),
      darkVertical: interfaceCopy('深竖线', {}, language),
      darkTrellis: interfaceCopy('深网格', {}, language)
    },
    stylePolicy: {
      inheritFirstRun: interfaceCopy('沿用首个文字格式', {}, language),
      preserveRuns: interfaceCopy('保留现有格式', {}, language)
    },
    readingOrder: {
      '0': interfaceCopy('上下文', {}, language),
      '1': interfaceCopy('从左到右', {}, language),
      '2': interfaceCopy('从右到左', {}, language)
    },
    highlight: {
      none: interfaceCopy('无高亮', {}, language),
      black: interfaceCopy('黑色', {}, language),
      blue: interfaceCopy('蓝色', {}, language),
      cyan: interfaceCopy('青色', {}, language),
      green: interfaceCopy('绿色', {}, language),
      magenta: interfaceCopy('品红色', {}, language),
      red: interfaceCopy('红色', {}, language),
      yellow: interfaceCopy('黄色', {}, language),
      white: interfaceCopy('白色', {}, language),
      darkBlue: interfaceCopy('深蓝色', {}, language),
      darkCyan: interfaceCopy('深青色', {}, language),
      darkGreen: interfaceCopy('深绿色', {}, language),
      darkMagenta: interfaceCopy('深品红色', {}, language),
      darkRed: interfaceCopy('深红色', {}, language),
      darkYellow: interfaceCopy('深黄色', {}, language),
      darkGray: interfaceCopy('深灰色', {}, language),
      lightGray: interfaceCopy('浅灰色', {}, language)
    }
  };
  const label = (key: string, entry: unknown) => {
    if (key === 'type' && typeof entry === 'string') return actions[entry] ?? entry;
    if (typeof entry !== 'string' && typeof entry !== 'number') return entry;
    return valueLabels[key]?.[String(entry)] ?? entry;
  };
  // A few commands nest a structured payload: setRangeStyle's style patch,
  // setConditionalFormat's rule, setPageLayout's pageLayout and the
  // delete/replaceParagraphRange ranges array. Localize those object keys and
  // values with the same tables so the session view does not leak raw field
  // names such as textColor, operator or marginTopPt. Other nested arrays
  // (docx paragraphs, runs) keep their original shape.
  const localize = (
    entry: unknown,
    override?: (key: string) => string | undefined,
    valueOverride?: (key: string, value: unknown) => string | undefined
  ): unknown =>
    Array.isArray(entry)
      ? entry.map((item) => localize(item, override, valueOverride))
      : record(entry)
        ? Object.fromEntries(
            Object.entries(record(entry)!).map(([key, value]) => [
              override?.(key) ?? fields[key] ?? key,
              typeof value === 'object' && value !== null
                ? localize(value, override, valueOverride)
                : (valueOverride?.(key, value) ?? label(key, value))
            ])
          )
        : entry;
  const NESTED_OBJECT_KEYS = new Set([
    'style',
    'rule',
    'pageLayout',
    'ranges',
    'range',
    'tabStops',
    'crop',
    'textInsets',
    'layers',
    'colors',
    'series'
  ]);
  // insertImage.picture and insertSlide.headline nest geometry with their own
  // meaning: picture.fit names cover/contain, and headline.size is a title
  // font size rather than the slide aspect ratio that top-level size names.
  const pictureLabels: Record<string, string> = {
    fit: '填充方式',
    focusX: '水平焦点',
    focusY: '垂直焦点',
    behindText: '置于文字后'
  };
  const headlineLabels: Record<string, string> = {
    x: '水平位置',
    y: '垂直位置',
    w: '宽度',
    h: '高度',
    size: '字号'
  };
  // Drawing layers reuse x/y/w/h and size for their own frame and text, and
  // kind names a shape preset rather than the xlsx validation type the shared
  // kind label would suggest.
  const layerLabels: Record<string, string> = {
    kind: '形状',
    x: '水平位置',
    y: '垂直位置',
    w: '宽度',
    h: '高度',
    size: '字号',
    fill: '填充',
    gradientTo: '渐变到',
    gradientAngle: '渐变角度',
    opacity: '不透明度',
    stroke: '描边颜色',
    strokeWidth: '描边宽度',
    headEnd: '起点箭头',
    tailEnd: '终点箭头',
    path: '路径',
    text: '正文',
    color: '文字颜色'
  };
  // setThemeColors.colors uses the semantic slot names the theme picker offers.
  const colorLabels: Record<string, string> = {
    ink: '主文字',
    accent: '强调色',
    paper: '背景',
    soft: '浅色强调',
    muted: '次要文字',
    accent3: '强调色 3',
    accent4: '强调色 4',
    accent5: '强调色 5',
    accent6: '强调色 6'
  };
  const nestedOverride = (key: string) => {
    if (key === 'picture') return (inner: string) => pictureLabels[inner];
    if (key === 'headline') return (inner: string) => headlineLabels[inner];
    if (key === 'layers') return (inner: string) => layerLabels[inner];
    if (key === 'colors') return (inner: string) => colorLabels[inner];
    return undefined;
  };
  // A layer kind names a shape preset, so reuse the preset value table instead
  // of the xlsx validation kind table.
  const layerValue = (key: string, value: unknown) =>
    key === 'kind' && typeof value === 'string' ? valueLabels['preset']?.[value] : undefined;
  // `order` means print order for xlsx setPageOrder but stacking depth for pptx
  // setElementOrder; the shared field label would misname the latter.
  const fieldLabel = (commandType: unknown, key: string) =>
    key === 'order' && commandType === 'setElementOrder'
      ? '层次'
      : key === 'range' &&
          (commandType === 'setTextRangeStyle' || commandType === 'replaceTextRange')
        ? '文字区间'
        : (fields[key] ?? key);
  return commands.map((command) => {
    const visible = record(officeContent(command));
    return visible
      ? Object.fromEntries(
          Object.entries(visible).map(([key, entry]) => {
            const override = nestedOverride(key);
            return [
              key === 'picture'
                ? '图片摆放'
                : key === 'headline'
                  ? '标题区域'
                  : fieldLabel(visible['type'], key),
              (NESTED_OBJECT_KEYS.has(key) || override) &&
              typeof entry === 'object' &&
              entry !== null
                ? localize(entry, override, key === 'layers' ? layerValue : undefined)
                : label(key, entry)
            ];
          })
        )
      : command;
  });
}
const officeRenderPreview = z.object({
  attachmentId: entityIdSchema,
  mediaType: z.enum(['image/svg+xml', 'image/png', 'image/jpeg', 'application/pdf']),
  sizeBytes: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/)
});

function officeInputPresentation(input: unknown, language: string): unknown {
  const fields = record(input);
  if (!fields) return input;
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      interfaceCopy(key, {}, language),
      key === '修改内容' && Array.isArray(value)
        ? value.map((command) => {
            const fields = record(command);
            return fields
              ? Object.fromEntries(
                  Object.entries(fields).map(([label, content]) => [
                    interfaceCopy(label, {}, language),
                    content
                  ])
                )
              : command;
          })
        : value
    ])
  );
}

function officeProviderName(name?: string) {
  if (
    name === 'keeco-office' ||
    name === 'plugin.keeco-office' ||
    name === 'KeeCo-Office' ||
    name === 'KeeCo Office'
  )
    return 'KeeCo-Office';
}
function officeRequestFailure(error: unknown, language: string) {
  return error === 'invalid_request'
    ? interfaceCopy('文档调用参数不符合工具要求。', {}, language)
    : undefined;
}

function officeOperationLabel(operation: string | undefined, language: string) {
  return interfaceCopy(officeActions[operation ?? ''] ?? '处理文档', {}, language);
}

function presentOfficeCall(
  input: unknown,
  output: unknown,
  operation: string | undefined,
  status: string,
  language: string
) {
  let documentFacts: Record<string, string | number> | undefined;
  let documentText: string | undefined;
  input = officeContent(input);
  const fields = record(input);
  const labels: Record<string, string> = {
    title: '文档名称',
    format: '格式',
    baseVersion: '基于版本',
    textSearch: '查找文字',
    commands: '修改内容',
    theme: '主题',
    variant: '配色',
    themeId: '主题',
    brandId: '品牌',
    preflight: '预览',
    pageIndex: '页码',
    overwrite: '覆盖',
    outline: '大纲',
    plan: '计划',
    targetVersion: '目标版本',
    resumeReview: '继续审阅',
    sourceSearch: '查找原文',
    formulaDependencies: '公式依赖',
    template: '模板',
    kind: '类型',
    source: '来源',
    tag: '标签',
    key: '标识',
    name: '名称',
    offset: '偏移',
    contentOffset: '内容偏移',
    sourceOffset: '原文偏移',
    purposes: '用途',
    colors: '颜色',
    fonts: '字体',
    acceptedPatchIndexes: '接受的修改',
    acceptedCommandIndexes: '接受的修改'
  };
  // Server enums that name a theme or a color variant: arguments.ts maps the
  // catalog id to a Chinese theme name and OFFICE_THEME_VARIANTS names each
  // variant, so the session view shows the same words the picker offers.
  const inputValues: Record<string, Record<string, string>> = {
    theme: {
      briefing: '商务汇报',
      launch: '科技发布',
      defense: '学术答辩',
      civic: '政务',
      studio: '创意',
      plain: '极简',
      blank: '空白',
      business: '简约商务',
      training: '培训讲义',
      report: '项目汇报',
      tech: '科技紫',
      vibrant: '活力暖橙',
      finance: '稳健墨绿',
      government: '政务庄重',
      medical: '医疗健康',
      education: '教育学堂',
      legal: '法务严谨',
      industrial: '智能制造',
      luxury: '轻奢雅金'
    },
    themeId: {
      briefing: '商务汇报',
      launch: '科技发布',
      defense: '学术答辩',
      civic: '政务',
      studio: '创意',
      plain: '极简',
      blank: '空白',
      business: '简约商务',
      training: '培训讲义',
      report: '项目汇报',
      tech: '科技紫',
      vibrant: '活力暖橙',
      finance: '稳健墨绿',
      government: '政务庄重',
      medical: '医疗健康',
      education: '教育学堂',
      legal: '法务严谨',
      industrial: '智能制造',
      luxury: '轻奢雅金'
    },
    variant: {
      default: '默认',
      business: '简约商务',
      training: '培训讲义',
      report: '项目汇报',
      tech: '科技紫',
      vibrant: '活力暖橙',
      finance: '稳健墨绿',
      government: '政务庄重',
      medical: '医疗健康',
      education: '教育学堂',
      legal: '法务严谨',
      industrial: '智能制造',
      luxury: '轻奢雅金'
    },
    kind: {
      theme: '主题',
      template: '内容模板'
    },
    source: {
      personal: '个人',
      enterprise: '企业',
      builtin: '内置'
    }
  };
  const nestedLabels: Record<string, Record<string, string>> = {
    template: { preserveStructure: '保留结构' },
    purposes: { order: '顺序', purpose: '用途说明' }
  };
  const relabel = (value: unknown, table: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(record(value)!).map(([inner, innerValue]) => [
        table[inner] ?? inner,
        innerValue
      ])
    );
  if (fields)
    input = Object.fromEntries(
      Object.entries(fields).map(([key, value]) => {
        const nested = nestedLabels[key];
        return [
          labels[key] ?? key,
          key === 'commands'
            ? officeCommands(value, language)
            : typeof value === 'string' && inputValues[key]
              ? (inputValues[key][value] ?? value)
              : nested && record(value)
                ? relabel(value, nested)
                : nested && Array.isArray(value)
                  ? value.map((entry) => (record(entry) ? relabel(entry, nested) : entry))
                  : value
        ];
      })
    );
  const renderResult = operation === 'render' ? record(record(output)?.result) : undefined;
  const renderPreview =
    operation === 'render' && status === 'succeeded'
      ? officeRenderPreview.safeParse(record(output)?.preview ?? renderResult?.preview).data
      : undefined;
  if (record(output)) {
    const file = record(output)!;
    const details: Record<string, string | number> = {};
    const filename = officeFileName(file);
    if (filename) details['文件名'] = filename;
    if (typeof file.format === 'string') details['格式'] = file.format.toUpperCase();
    if (typeof file.version === 'number') details['版本'] = file.version;
    const metadata = record(file.metadata);
    let hasSlideText = false;
    if (typeof metadata?.text === 'string') documentText = metadata.text;
    else if (Array.isArray(metadata?.blocks)) {
      documentText = metadata.blocks
        .map((block) => record(block)?.text)
        .filter((text): text is string => typeof text === 'string')
        .join('\n');
    } else if (Array.isArray(metadata?.slides)) {
      const slides = metadata.slides
        .map((slide) => {
          const elements = record(slide)?.elements;
          return Array.isArray(elements)
            ? elements
                .map((element) => record(element)?.text)
                .filter((text): text is string => typeof text === 'string' && text.length > 0)
                .join('\n\n')
            : '';
        })
        .filter(Boolean);
      if (slides.length) {
        documentText = slides.join('\n\n────\n\n');
        hasSlideText = true;
      }
    }
    const statistics = record(metadata?.statistics);
    for (const [key, name] of Object.entries({
      tables: interfaceCopy('表格数', {}, language),
      characters: interfaceCopy('字符数', {}, language),
      paragraphs: interfaceCopy('段落数', {}, language)
    })) {
      const value = statistics?.[key];
      if (typeof value === 'number') details[name] = value;
    }
    // File facts and substantive contents are independent: a filename must
    // never suppress the body returned by inspect or another operation.
    if (Object.keys(details).length) {
      documentFacts = details;
    }
    // A published render occupies DSH's media seat. The retained SVG or byte
    // payload represents the same media and has no text-result presentation.
    const visible = renderPreview
      ? {}
      : Object.fromEntries(
          Object.entries(record(officeContent(file)) ?? {}).filter(
            ([key]) =>
              !['sourceName', 'format', 'version'].includes(key) &&
              !(key === 'name' && file.name === filename)
          )
        );
    if (record(visible.metadata)) {
      // Preserve separately returned body content alongside prose. The
      // remaining Office layout/style/editability metadata is diagnostic,
      // not another user-facing result card.
      const remaining = Object.fromEntries(
        Object.entries(record(visible.metadata) ?? {}).filter(
          ([key]) =>
            ['content', 'tables', 'sheets', 'worksheets', 'slides'].includes(key) &&
            !(key === 'slides' && hasSlideText)
        )
      );
      if (Object.keys(remaining).length) visible.metadata = remaining;
      else delete visible.metadata;
    }
    output = Object.keys(visible).length ? visible : undefined;
  }
  const rowDisplay = {
    category: operation ? (operation === 'export' ? 'export' : 'document') : undefined,
    structured: Boolean(operation),
    facts: documentFacts && {
      title: interfaceCopy('文档信息', {}, language),
      items: Object.entries(documentFacts).map(([key, value]) => ({
        key,
        text: key === '文件名' ? value : [interfaceCopy(key, {}, language), value].join(' ')
      }))
    },
    body: documentText
      ? { title: interfaceCopy('文档内容', {}, language), text: documentText }
      : undefined
  };
  return {
    input,
    output,
    subject: documentFacts?.['文件名'] as string | undefined,
    documentFacts,
    documentText,
    renderPreview,
    rowDisplay
  };
}

export const officeRecordedTool: RecordedTool = {
  tools: [...officeEnvelopes, ...Object.keys(officeActions).map((action) => 'office.' + action)],
  decode: officeCallReceipt,
  label: officeOperationLabel,
  present: presentOfficeCall,
  inputPresentation: officeInputPresentation,
  providerName: officeProviderName,
  requestFailure: officeRequestFailure,
  failure: officeCallFailure,
  sourceLabel: (kind) => (kind === 'office-document' ? interfaceCopy('Office 文档') : undefined),
  draft: (tool) => ({
    fileWrite: tool === 'office.use' || tool === 'plugin.keeco-office',
    contentKey: 'commands',
    showTarget: true
  }),
  targetName: officeTargetName,
  fileVersion: officeFileVersion,
  approval: officeApproval,
  messageLabel: savedPageLabel
};

const CONTENT_FIELDS = [
  '正文',
  '内容',
  '标题',
  '名称',
  '要点',
  '段落',
  '公式',
  '单元格',
  '单元格区域'
];

/** One readable line per Office command, from the labels presentCall already translated. */
function officeChanges(input: unknown, formatInTitle = false): string[] {
  const fields = record(input);
  if (!fields) return [];
  const commands = fields['修改内容'];
  if (Array.isArray(commands))
    return commands.map((command) => {
      const entry = record(command);
      if (!entry) return interfaceCopy('修改内容');
      const action = typeof entry['操作'] === 'string' ? entry['操作'] : interfaceCopy('修改内容');
      const find = entry['查找文字'] ?? entry['原文'];
      const replacement = entry['替换为'];
      if (typeof find === 'string' && typeof replacement === 'string')
        return `${action}：“${clip(find, 28)}” → “${clip(replacement, 28)}”`;
      const content = CONTENT_FIELDS.map((key) => textOf(entry[key])).find(Boolean);
      return content ? `${action}：${clip(content, 60)}` : action;
    });
  const lines: string[] = [];
  if (typeof fields['文档名称'] === 'string')
    lines.push(interfaceCopy('文档名称：{{v0}}', { v0: fields['文档名称'] }));
  if (!formatInTitle && typeof fields['格式'] === 'string')
    lines.push(interfaceCopy('格式：{{v0}}', { v0: fields['格式'].toUpperCase() }));
  if (typeof fields['查找文字'] === 'string')
    lines.push(interfaceCopy('查找文字：{{v0}}', { v0: clip(fields['查找文字'], 60) }));
  return lines;
}

function officeApproval(
  item: SessionItemView,
  items: readonly SessionItemView[],
  view: { input: unknown; subject?: string; identity: string }
) {
  const officeReceipt = officeCallReceipt(item.payload);
  if (!officeReceipt) return;
  const newDocumentName = record(view.input)?.['文档名称'];
  const targetName =
    view.subject ??
    officeTargetName(item, items) ??
    (typeof newDocumentName === 'string' && newDocumentName.trim() ? newDocumentName : undefined);
  const format = record(view.input)?.['格式'];
  const extensions: Record<string, string> = {
    docx: '.docx',
    xlsx: '.xlsx',
    pptx: '.pptx',
    markdown: '.md',
    text: '.txt'
  };
  const formatKey = typeof format === 'string' ? format.toLowerCase() : '';
  const extension = Object.hasOwn(extensions, formatKey) ? extensions[formatKey] : undefined;
  const formatInTitle = officeReceipt?.operation === 'create' && !!targetName && !!extension;
  const target =
    formatInTitle && !targetName!.toLowerCase().endsWith(extension!)
      ? `${targetName}${extension}`
      : targetName;
  const changes = officeChanges(view.input, formatInTitle).filter(
    (line) => !targetName || !line.endsWith(`：${targetName}`)
  );
  const document = target ? `「${target}」` : interfaceCopy('这份文档');
  const effect =
    view.identity === 'confirm'
      ? interfaceCopy('确认后，修改提案会写入{{v0}}', { v0: document })
      : '';
  return { category: 'edit', changes, target, effect };
}
