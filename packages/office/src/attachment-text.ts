import type { AttachmentTextExtraction as DocumentAttachmentTextExtraction } from '@keeco/document/portable';
import type { OfficeFormat } from './formats-core.js';

export interface AttachmentTextExtraction extends DocumentAttachmentTextExtraction {
  parserVersion: 'office-inspect-v2';
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const rows = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(object) : [];

export function slideBodyText(slide: Record<string, unknown>) {
  const lines: string[] = [];
  for (const element of rows(slide['elements'])) {
    if (typeof element['text'] === 'string') lines.push(element['text']);
    for (const cell of rows(element['cells']))
      if (typeof cell['text'] === 'string') lines.push(cell['text']);
  }
  return lines.filter(Boolean).join('\n');
}

/** Uses the existing format inspections; no second PDF/Office parser. */
export function attachmentTextFromInspection(
  format: OfficeFormat,
  metadata: unknown
): Pick<AttachmentTextExtraction, 'text' | 'truncated' | 'sheets'> {
  const view = object(metadata);
  const lines: string[] = [];
  let truncated = view['textTruncated'] === true;
  if (format === 'pdf') {
    if (typeof view['text'] === 'string') lines.push(view['text']);
    else
      for (const page of rows(view['pages'])) {
        if (typeof page['text'] === 'string') lines.push(page['text']);
      }
  } else if (format === 'docx') {
    for (const block of rows(view['blocks'])) {
      if (typeof block['text'] === 'string') lines.push(block['text']);
    }
  } else if (format === 'xlsx') {
    for (const sheet of rows(view['sheets'])) {
      lines.push(`工作表：${String(sheet['name'] ?? sheet['sheetId'] ?? '')}`);
      truncated ||= sheet['truncated'] === true;
      for (const cell of rows(sheet['cells']))
        lines.push(
          `${String(cell['cell'] ?? '')}: ${String(cell['value'] ?? '')}${cell['formula'] ? ` [公式：${String(cell['formula'])}，${String(cell['calculation'] ?? 'deferred')}]` : ''}`
        );
    }
  } else if (format === 'pptx') {
    for (const slide of rows(view['slides'])) {
      lines.push(`幻灯片：${String(slide['slideId'] ?? '')}`);
      lines.push(slideBodyText(slide));
      if (typeof slide['notes'] === 'string') lines.push(slide['notes']);
    }
  } else if (typeof view['text'] === 'string') lines.push(view['text']);
  const text = lines.filter(Boolean).join('\n');
  if (!text.trim()) throw new Error('文件没有可提取的文本，图片或扫描件需要先完成 OCR。');
  return {
    text,
    truncated,
    ...(format === 'xlsx'
      ? {
          sheets: rows(view['sheets']).map((sheet) => ({
            key: String(sheet['sheetId']),
            name: String(sheet['name']),
            cells: rows(sheet['cells']).map((cell) => ({
              cell: String(cell['cell']),
              value: String(cell['sourceValue'] ?? cell['value'] ?? ''),
              type: String(cell['valueType'] ?? 'unknown'),
              formula: String(cell['formula'] ?? ''),
              calculation: String(cell['calculation'] ?? '')
            }))
          }))
        }
      : {})
  };
}
