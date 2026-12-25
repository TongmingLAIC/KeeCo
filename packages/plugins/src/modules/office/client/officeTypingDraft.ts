import { mergeWordText } from '@keeco/office/word-merge';
import type { DocxBlock, OfficeCommand, OfficeDocument } from '@keeco/shared/api/types/office';
import { sheetCellPosition, sheetWindowCovers } from './officeSheetWindow';
import { pptTextCommands } from './officeTextEdit';

export type Draft = {
  staged: Record<string, OfficeCommand[]>;
  values: Record<string, string>;
  formulaClears?: string[];
};

export function editingSheetCell(input: Element | null, documentId?: string) {
  const owner = input
    ?.closest('[data-office-document-id]')
    ?.getAttribute('data-office-document-id');
  if (owner && documentId && owner !== documentId) return false;
  return Boolean(
    input?.matches('input, textarea') &&
    (input.closest('.office-grid-editor [data-editing="true"]') ||
      input.closest('.office-formula-bar'))
  );
}

function sheetCell(doc: OfficeDocument, sheetId: string, address: string) {
  const inspect = doc.result?.inspect;
  const [sheet, duplicate] = inspect?.sheets?.filter((item) => item.sheetId === sheetId) ?? [];
  const position = sheetCellPosition(address);
  if (
    !sheet ||
    duplicate ||
    sheet.editable === false ||
    !position ||
    !sheetWindowCovers(sheet, Boolean(inspect?.partial), position.row, position.column)
  )
    return;
  const [cell, repeated] = sheet.cells.filter((item) => item.cell === address);
  if (repeated || cell?.truncated || (!cell && sheet.truncated)) return;
  return {
    name: sheet.name,
    merged: JSON.stringify(sheet.mergedCells),
    value: cell?.formula ? '=' + cell.formula : (cell?.value ?? ''),
    // Recalculation changes a formula's cached value without editing the formula.
    content: JSON.stringify(cell?.formula ? [cell.formula, cell.format, cell.hyperlink] : cell)
  };
}

function slideText(doc: OfficeDocument, id: string) {
  const slides = doc.result?.inspect?.slides;
  const [slide, duplicate] =
    slides?.filter((page) => page.elements.some((item) => item.elementId === id)) ?? [];
  const [element, repeated] = slide?.elements.filter((item) => item.elementId === id) ?? [];
  if (
    !slides ||
    !slide ||
    duplicate ||
    !element ||
    repeated ||
    element.parentId ||
    element.kind !== 'shape' ||
    element.capability !== 'editableVerified'
  )
    return;
  return {
    element,
    location: JSON.stringify([
      slide.slideId,
      slides.indexOf(slide),
      slide.elements.indexOf(element),
      element.name,
      element.xEmu,
      element.yEmu,
      element.cxEmu,
      element.cyEmu
    ])
  };
}

export function officeTypingDraft(baseline: OfficeDocument, draft: Draft, latest = baseline) {
  if (
    latest.documentId !== baseline.documentId ||
    latest.format !== baseline.format ||
    latest.version < baseline.version
  )
    return;
  if (baseline.format === 'docx') return wordTypingDraft(baseline, draft, latest);
  if (baseline.format !== 'xlsx' && baseline.format !== 'pptx') return;
  const moved = { draft, missing: true, conflict: '无法确认编辑位置是否改变，草稿已保留。' };
  // A matching address alone cannot distinguish inserted rows or a recreated shape.
  const safeAfter = latest.result?.replaySafeAfter;
  if (
    latest !== baseline &&
    (safeAfter === undefined ||
      !Number.isSafeInteger(safeAfter) ||
      safeAfter < 0 ||
      baseline.version < safeAfter)
  )
    return moved;
  const next: Draft = { staged: {}, values: {}, formulaClears: draft.formulaClears };
  const changes: string[] = [];
  let matched = false;
  for (const [key, commands] of Object.entries(draft.staged)) {
    const value = draft.values[key];
    if (baseline.format === 'xlsx') {
      if (!commands.length) continue;
      const [prefix, sheetId, cell] = key.split(':');
      if (
        prefix !== 'cell' ||
        !sheetId ||
        !cell ||
        key !== `cell:${sheetId}:${cell}` ||
        !commands.every(
          (command) =>
            command.sheetId === sheetId &&
            (command.type === 'setRangeValues'
              ? command.range === cell && JSON.stringify(command.values) === '[[null]]'
              : (command.type === 'setTableCell' || command.type === 'setCellFormula') &&
                command.cell === cell)
        )
      )
        return;
      const original = sheetCell(baseline, sheetId, cell);
      const current = sheetCell(latest, sheetId, cell);
      if (
        !original ||
        !current ||
        original.name !== current.name ||
        original.merged !== current.merged
      )
        return moved;
      if (original.content !== current.content) {
        changes.push(`${current.name} 的 ${cell} 已更新为「${current.value.slice(0, 80)}」。`);
      }
      next.staged[key] = commands;
    } else {
      if (!key.startsWith('text:') || typeof value !== 'string') return;
      const id = key.slice(5);
      if (
        !id ||
        !commands.every(
          (command) =>
            command.elementId === id &&
            (command.type === 'replaceTextRange' || command.type === 'setTextBody')
        )
      )
        return;
      const original = slideText(baseline, id);
      const current = slideText(latest, id);
      if (!original || !current || original.location !== current.location) return moved;
      if (JSON.stringify(original.element) !== JSON.stringify(current.element)) {
        changes.push(
          `文本框「${current.element.name}」已更新为「${current.element.text.slice(0, 80)}」。`
        );
      }
      next.staged[key] = pptTextCommands(current.element, value);
    }
    if (value !== undefined) next.values[key] = value;
    matched = true;
  }
  if (!matched) return;
  return {
    draft: next,
    missing: false,
    conflict: changes.length ? changes.join('') + '你的草稿已保留。' : undefined
  };
}

function plainParagraph(block?: DocxBlock): block is DocxBlock & { text: string } {
  return (
    block?.type === 'paragraph' &&
    block.editable !== false &&
    !block.truncated &&
    !block.images?.length &&
    !block.textSegments?.length &&
    typeof block.text === 'string'
  );
}

function paragraphStructure(block: DocxBlock) {
  const format = JSON.stringify(block.runs?.[0]?.format ?? {});
  if (
    block.hasHyperlinks ||
    block.bookmarks?.length ||
    block.checkbox ||
    block.ruby?.length ||
    block.shapes?.length ||
    block.textBoxes?.length ||
    block.runs?.some((run) => run.link || run.note || JSON.stringify(run.format ?? {}) !== format)
  )
    return;
  return JSON.stringify({ ...block, text: '', runs: format });
}

function wordTypingDraft(baseline: OfficeDocument, draft: Draft, latest = baseline) {
  const blocks = baseline.result?.inspect?.blocks;
  const updated = latest.result?.inspect?.blocks;
  if (!blocks || !updated) return;
  const next: Draft = { staged: {}, values: {} };
  const changes: string[] = [];
  let matched = false;
  let missing = false;
  for (const [key, commands] of Object.entries(draft.staged)) {
    if (!commands.length) continue;
    const command = commands[0]!;
    if (
      commands.length !== 1 ||
      command.type !== 'setTextBody' ||
      !command.blockId ||
      key !== `block:${command.blockId}` ||
      typeof command.text !== 'string'
    )
      return;
    const [original, duplicate] = blocks.filter((block) => block.blockId === command.blockId);
    if (!plainParagraph(original) || duplicate) return;
    const [current, repeated] = updated.filter((block) => block.blockId === command.blockId);
    matched = true;
    if (
      repeated ||
      (current !== original && JSON.stringify(current) !== JSON.stringify(original))
    ) {
      const index = blocks.filter((block) => block.type === 'paragraph').indexOf(original) + 1;
      if (!plainParagraph(current) || repeated) {
        missing = true;
        changes.push(`原第 ${index} 段已删除或无法编辑。`);
      } else {
        const structure = paragraphStructure(original);
        if (structure && structure === paragraphStructure(current)) {
          const text = mergeWordText(original.text, command.text, current.text);
          if (text !== undefined) {
            if (text !== current.text) {
              next.staged[key] = [{ ...command, text }];
              next.values[key] = text;
            }
            continue;
          }
        }
        const position = updated.filter((block) => block.type === 'paragraph').indexOf(current) + 1;
        const text = Array.from(current.text);
        const before = Array.from(original.text);
        const firstChange = text.findIndex((character, i) => before[i] !== character);
        const start = Math.max(
          0,
          Math.min(text.length - 80, (firstChange < 0 ? text.length : firstChange) - 24)
        );
        const snippet =
          (start ? '…' : '') +
          text.slice(start, start + 80).join('') +
          (text.length > start + 80 ? '…' : '');
        changes.push(`第 ${position} 段也有更新。最新内容为「${snippet}」。`);
      }
    }
    next.staged[key] = commands;
    next.values[key] = command.text;
  }
  if (!matched) return;
  return {
    draft: next,
    missing,
    conflict: changes.length ? changes.join('') + '你的草稿已保留。' : undefined
  };
}
