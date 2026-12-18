import { inflateSync } from 'fflate';
import { sha256BytesHex } from '@keeco/contracts/sha256';
import { installDocumentResourceBudget } from '@keeco/document/portable';
import { DocxFormatEngine, XlsxFormatEngine, installOfficePlatform } from '@keeco/office/reader';
import { displayList, openDocument, parseZip, renderSvg } from '@keeco/office-kernel';
import type { DocxBlock, XlsxSheet } from '@keeco/shared/api/types/office';
import { officeSheetTabs } from './officeSheetEditing';

export type BytesFormat = 'docx' | 'xlsx' | 'pptx';
export type PageRequest = {
  page: number;
  row: number;
  column: number;
  sheetId?: string;
  overview?: boolean;
};
export type BytesPage = {
  targets: string[];
  blocks?: DocxBlock[];
  sheets?: XlsxSheet[];
  sheet?: XlsxSheet;
  width?: number;
  height?: number;
  svg?: string;
};

const expandedLimit = 48 * 1024 * 1024;
function inflate(data: Uint8Array, max: number, expected?: number) {
  if (
    expected === undefined ||
    !Number.isSafeInteger(expected) ||
    expected < 0 ||
    expected > Math.min(max, expandedLimit)
  )
    throw new Error('文档展开后超过预览限制');
  const bytes = inflateSync(data, { out: new Uint8Array(expected + 1) });
  if (bytes.length !== expected) throw new Error('文档压缩数据无效');
  return bytes;
}

export function openOfficeBytes(
  format: BytesFormat,
  bytes: Uint8Array,
  mobile = false
): (request: PageRequest) => BytesPage {
  const { entries } = parseZip(bytes);
  if (
    entries.length > 4000 ||
    entries.reduce((sum, part) => sum + part.uncompressedSize, 0) > expandedLimit
  )
    throw new Error('文档展开后超过预览限制');
  installDocumentResourceBudget((amplification) => Math.floor((128 * 1024 * 1024) / amplification));
  const host = {
    sha256: sha256BytesHex,
    inflate(data: Uint8Array, method: number, expected?: number) {
      if (method !== 8) throw new Error('不支持此压缩格式');
      return inflate(data, expandedLimit, expected);
    }
  };
  const unavailable = (): never => {
    throw new Error('预览不支持此操作');
  };
  installOfficePlatform({
    host,
    inflate,
    now: Date.now,
    theme: unavailable,
    validateImage: unavailable
  });
  if (format === 'pptx') {
    const opened = openDocument(bytes, host);
    const slides = opened.model.slides;
    const targets = slides.map((_, i) => String(i + 1));
    if (!slides.length) return () => ({ targets: [] });
    return ({ page, overview }) => {
      if (overview)
        return { targets, width: opened.model.pageWidthEmu, height: opened.model.pageHeightEmu };
      const slide = slides[page];
      if (!slide) throw new Error('未找到幻灯片');
      return {
        targets: mobile ? [] : targets,
        svg: renderSvg(displayList(opened.model, slide.slideId, opened.parts))
      };
    };
  }
  if (format === 'docx') {
    const blocks = new DocxFormatEngine().inspect(bytes).metadata.blocks as DocxBlock[];
    return () => ({ targets: [], blocks });
  }
  const engine = new XlsxFormatEngine();
  const catalog = engine.inspect(bytes).metadata.sheets as XlsxSheet[];
  const sheets = (mobile ? officeSheetTabs(catalog).visible : catalog).map(
    ({ name, sheetId, rowCount, columnCount, rightToLeft }) => ({
      name,
      sheetId,
      rowCount,
      columnCount,
      rightToLeft,
      cells: []
    })
  );
  return ({ page, row, column, overview, sheetId: selected }) => {
    if (overview && sheets.length) return { targets: [], sheets };
    const sheetId = mobile
      ? sheets.find((item) => item.sheetId === selected)?.sheetId
      : sheets[page]?.sheetId;
    if (!sheetId) throw new Error('未找到工作表');
    const window = engine.inspect(bytes, {
      sheetId,
      rowStart: row,
      columnStart: column,
      rowCount: 40,
      columnCount: 10
    });
    return {
      targets: mobile ? [] : sheets.map((sheet) => sheet.name),
      sheet: (window.metadata.sheets as XlsxSheet[]).find((sheet) => sheet.sheetId === sheetId)
    };
  };
}
