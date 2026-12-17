import type { DocxBlock, OfficeCommand } from '@keeco/shared/api/types/office';
import { applyWordFormatChange, type WordFormatChange } from './OfficeWordStyle';

const isText = (command: OfficeCommand) =>
  command.type === 'setTextBody' || command.type === 'setTextSegment';
const isStyle = (command: OfficeCommand) =>
  command.type === 'setRunStyle' || command.type === 'setParagraphStyle';
const touchesStructure = (command: OfficeCommand, blockId: unknown) =>
  ['replaceParagraphRange', 'deleteParagraphRange'].includes(command.type) &&
  Array.isArray(command.ranges) &&
  command.ranges.some((range) => range.blockId === blockId);

/** A style range belongs to the text present when it was applied. Keep text/style
 * boundaries in order, while coalescing ordinary consecutive typing as before. */
export function stageWordCommands(
  staged: Record<string, OfficeCommand[]>,
  key: string,
  commands: OfficeCommand[],
  value?: string
): Record<string, OfficeCommand[]> {
  const previous = staged[key];
  const reset =
    value === undefined
      ? undefined
      : (wordSegmentCommand(key, value) ??
        (key.startsWith('block:')
          ? { type: 'setTextBody', blockId: key.slice(6), text: value }
          : undefined));
  const incoming = commands[0] ?? reset;
  if (!incoming?.blockId || (!isText(incoming) && !isStyle(incoming))) {
    const next = { ...staged };
    delete next[key];
    return { ...next, [key]: commands };
  }
  const entries = Object.entries(staged);
  const position = entries.findIndex(([entry]) => entry === key);
  const crossed =
    position >= 0 &&
    entries
      .slice(position + 1)
      .some(([, items]) =>
        items.some(
          (command) =>
            touchesStructure(command, incoming.blockId) ||
            (command.blockId === incoming.blockId &&
              (isText(incoming) ? isStyle(command) : isText(command)))
        )
      );
  const historicalText = entries.some(
    ([entry, items]) =>
      entry.startsWith('word-history:') &&
      items.some((command) => command.blockId === incoming.blockId && isText(command))
  );
  const effective = !commands.length && reset && (crossed || historicalText) ? [reset] : commands;
  const next: Record<string, OfficeCommand[]> = {};
  let historyKey = `word-history:${key}:1`;
  for (let sequence = 2; historyKey in staged; sequence++)
    historyKey = `word-history:${key}:${sequence}`;
  for (const [entry, items] of entries) {
    if (entry !== key) next[entry] = items;
    else if (crossed && previous?.length) next[historyKey] = previous;
  }
  next[key] = effective;
  return next;
}

type Run = NonNullable<DocxBlock['runs']>[number];
function sliceRuns(runs: Run[], start: number, end: number): Run[] {
  let offset = 0;
  return runs.flatMap((run) => {
    const chars = [...run.text];
    const from = Math.max(0, start - offset),
      to = Math.min(chars.length, end - offset);
    offset += chars.length;
    return from < to ? [{ ...run, text: chars.slice(from, to).join('') }] : [];
  });
}

/** Replay the same scalar text differences and style boundaries sent to Office.
 * This model is for rendering only; native document bytes remain backend-owned. */
export function wordDraftBlock(
  block: DocxBlock,
  staged: Record<string, OfficeCommand[]>
): DocxBlock {
  let text = block.text ?? '';
  let runs: Run[] = block.runs?.length ? block.runs : [{ text, format: {} }];
  let checkbox = block.checkbox;
  // Removing a todo must drop the checkbox the inspected block still carries, and
  // `exactOptionalPropertyTypes` rejects a literal `checkbox: undefined` for that,
  // so the draft is rebuilt from the block without the key.
  const { checkbox: _checkbox, ...blockWithoutCheckbox } = block;
  const segments = block.textSegments ? [...block.textSegments] : undefined;
  const format = { ...(block.textBaseFormat ?? block.format) };
  // Paragraph layout is independent of inherited character defaults. Never
  // inherit the first run's direct character style from inspect.format here.
  for (const key of [
    'align',
    'lineSpacingPercent',
    'lineSpacingPt',
    'lineSpacingRule',
    'firstLineChars',
    'spaceBeforePt',
    'spaceAfterPt',
    'outlineLevel',
    'pageBreakBefore'
  ] as const)
    if (block.format?.[key] !== undefined) Object.assign(format, { [key]: block.format[key] });
  const replace = (before: string, after: string, offset: number) => {
    const oldChars = [...before],
      newChars = [...after];
    let prefix = 0,
      suffix = 0;
    while (
      prefix < oldChars.length &&
      prefix < newChars.length &&
      oldChars[prefix] === newChars[prefix]
    )
      prefix++;
    while (
      suffix < oldChars.length - prefix &&
      suffix < newChars.length - prefix &&
      oldChars.at(-1 - suffix) === newChars.at(-1 - suffix)
    )
      suffix++;
    if (prefix === oldChars.length && prefix === newChars.length) return;
    const end = oldChars.length - suffix;
    let cursor = 0;
    const inserted = newChars.slice(prefix, newChars.length - suffix).join('');
    const region =
      offset === 0 && oldChars.length === [...text].length
        ? runs
        : sliceRuns(runs, offset, offset + oldChars.length);
    let replaced = false;
    const updated = region.map((run) => {
      const chars = [...run.text],
        start = cursor,
        stop = start + chars.length;
      cursor = stop;
      if (
        prefix === end
          ? replaced || prefix < start || prefix > stop
          : stop <= prefix || start >= end
      )
        return run;
      const left = Math.max(0, Math.min(chars.length, prefix - start));
      const right = Math.max(0, Math.min(chars.length, end - start));
      const middle = replaced ? '' : inserted;
      replaced = true;
      return { ...run, text: chars.slice(0, left).join('') + middle + chars.slice(right).join('') };
    });
    if (!region.length && inserted) updated.push({ text: inserted, format: {} });
    runs = [
      ...sliceRuns(runs, 0, offset),
      ...updated,
      ...sliceRuns(runs, offset + oldChars.length, [...text].length)
    ];
    text =
      [...text].slice(0, offset).join('') +
      after +
      [...text].slice(offset + oldChars.length).join('');
  };
  for (const command of Object.values(staged).flat()) {
    if (command.blockId !== block.blockId) continue;
    if (command.type === 'setTodo') {
      if (command.present === true) checkbox = { checked: command.checked === true };
      else if (command.present === false) checkbox = undefined;
      continue;
    }
    if (command.type === 'setTextBody' && typeof command.text === 'string')
      replace(text, command.text, 0);
    else if (
      command.type === 'setTextSegment' &&
      segments &&
      typeof command.segmentIndex === 'number' &&
      typeof command.text === 'string'
    ) {
      const index = command.segmentIndex;
      if (segments[index] === undefined) continue;
      const offset = [...segments.slice(0, index).join('')].length;
      replace(segments[index]!, command.text, offset);
      segments[index] = command.text;
    } else if (isStyle(command)) {
      const { type: _type, blockId: _id, ...change } = command;
      const start = typeof command.start === 'number' ? command.start : 0;
      const end = typeof command.count === 'number' ? start + command.count : [...text].length;
      let offset = 0;
      runs = runs.flatMap((run) => {
        const length = [...run.text].length;
        const from = offset,
          to = offset + length;
        offset = to;
        const apply = (run: Run): Run => {
          const styled = { ...run.format };
          applyWordFormatChange(styled, change as WordFormatChange, block.textBaseFormat ?? {});
          return { ...run, format: styled };
        };
        if (command.start === undefined) return [apply(run)];
        if (to <= start || from >= end) return [run];
        return [
          ...sliceRuns([run], 0, start - from),
          ...sliceRuns([run], Math.max(0, start - from), end - from).map(apply),
          ...sliceRuns([run], end - from, length)
        ];
      });
      if (command.start === undefined)
        applyWordFormatChange(format, change as WordFormatChange, block.textBaseFormat ?? {});
      else if (
        !block.textBaseFormat &&
        block.runs?.[0]?.format?.textColor !== undefined &&
        (change.textColor === 'none' || change.clearFormatting)
      )
        delete format.textColor;
    }
  }
  const draft: DocxBlock = {
    ...block,
    text,
    runs,
    format,
    ...(format.outlineLevel !== undefined ? { outlineLevel: format.outlineLevel } : {}),
    ...(format.pageBreakBefore !== undefined
      ? { pageBreakBefore: Boolean(format.pageBreakBefore) }
      : {}),
    ...(segments ? { textSegments: segments } : {})
  };
  if (checkbox) draft.checkbox = checkbox;
  else delete draft.checkbox;
  return draft;
}

/** Fold staged paragraph merges into the render baseline. Later text/style edits
 * still replay normally; the server owns validation and native document bytes. */
export function wordStructuralDraft(
  source: DocxBlock[],
  staged: Record<string, OfficeCommand[]>
): { blocks: DocxBlock[]; staged: Record<string, OfficeCommand[]> } {
  let blocks = source;
  let pending: Record<string, OfficeCommand[]> = {};
  for (const [key, commands] of Object.entries(staged)) {
    for (const [index, command] of commands.entries()) {
      if (
        !['replaceParagraphRange', 'deleteParagraphRange'].includes(command.type) ||
        !Array.isArray(command.ranges) ||
        (command.type === 'replaceParagraphRange' &&
          (typeof command.text !== 'string' || command.text.includes('\n')))
      ) {
        pending[`${key}:${index}`] = [command];
        continue;
      }
      const ranges = command.ranges as {
        blockId: string;
        start: number;
        end: number;
        expectedText: string;
      }[];
      const rendered = blocks.map((block) => wordDraftBlock(block, pending));
      const position = rendered.findIndex((block) => block.blockId === ranges[0]?.blockId);
      const selected = rendered.slice(position, position + ranges.length);
      if (
        position < 0 ||
        ranges.length < 2 ||
        selected.length !== ranges.length ||
        selected.some(
          (block, i) =>
            block.blockId !== ranges[i]!.blockId || block.text !== ranges[i]!.expectedText
        )
      )
        continue;
      const head = selected[0]!,
        tail = selected.at(-1)!;
      const first = ranges[0]!,
        last = ranges.at(-1)!;
      const text = command.type === 'replaceParagraphRange' ? String(command.text) : '';
      const runs = (block: DocxBlock): Run[] =>
        block.runs?.length ? block.runs : [{ text: block.text ?? '', format: {} }];
      const headRuns = runs(head);
      let offset = 0;
      const insertion =
        headRuns.find((run) => (offset += [...run.text].length) > first.start) ?? headRuns.at(-1);
      const mergedRuns = [
        ...sliceRuns(headRuns, 0, first.start),
        ...(text ? [{ text, format: insertion?.format ?? {} }] : []),
        ...sliceRuns(runs(tail), last.end, [...(tail.text ?? '')].length).map((run) => ({
          ...run,
          format: {
            bold: false,
            italic: false,
            underline: false,
            strike: false,
            highlight: 'none',
            verticalAlign: 'baseline' as const,
            ...tail.textBaseFormat,
            ...run.format
          }
        }))
      ];
      const merged = {
        ...head,
        text: mergedRuns.map((run) => run.text).join(''),
        runs: mergedRuns
      };
      blocks = [
        ...rendered.slice(0, position),
        merged,
        ...rendered.slice(position + ranges.length)
      ];
      pending = {};
    }
  }
  return { blocks, staged: pending };
}

export const wordSegmentKey = (blockId: string, segmentIndex: number) =>
  `word-segment:${blockId}:${segmentIndex}`;

export function wordSegmentCommand(key: string, text: string): OfficeCommand | undefined {
  const match = /^word-segment:(p[1-9]\d{0,9}):(\d{1,3})$/.exec(key);
  if (!match || Number(match[2]) > 200) return;
  return { type: 'setTextSegment', blockId: match[1], segmentIndex: Number(match[2]), text };
}

export function wordDraftText(block: DocxBlock | undefined, values: Record<string, string>) {
  if (!block) return '';
  return block.textSegments
    ? block.textSegments
        .map((text, index) => values[wordSegmentKey(block.blockId, index)] ?? text)
        .join('')
    : (values[`block:${block.blockId}`] ?? block.text ?? '');
}
