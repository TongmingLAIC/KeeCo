import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { EditableText, NonEditableInline } from '@keeco/components/basic';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react';
import type { DocxBlock } from '@keeco/shared/api/types/office';
import { layoutWordScale } from './OfficeWordScale';
import { OfficeWordContent, type WordImage } from './OfficeWordContent';
import {
  wordTextStyle,
  applyWordFormatChange,
  underlineStyle,
  type WordFormatChange
} from './OfficeWordStyle';
export { wordFontFamily, wordTextStyle } from './OfficeWordStyle';

import type { WordTextRange } from './OfficeWordStyle';
export type { WordTextRange } from './OfficeWordStyle';
type TextFormat = NonNullable<DocxBlock['format']>;

/** Reconcile the native caret when undo/redo changes text outside an input event. */
export function wordRangeAfterTextChange(
  before: string,
  after: string,
  range: WordTextRange
): WordTextRange {
  const oldChars = [...before],
    newChars = [...after];
  const delta = newChars.length - oldChars.length;
  const candidate = range.start + delta;
  if (!range.count && candidate >= 0 && candidate <= newChars.length) {
    const common = Math.min(range.start, candidate);
    if (
      oldChars.slice(0, common).join('') === newChars.slice(0, common).join('') &&
      oldChars.slice(range.start).join('') === newChars.slice(candidate).join('')
    )
      return { start: candidate, count: 0 };
  }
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
  const oldEnd = oldChars.length - suffix,
    newEnd = newChars.length - suffix;
  const map = (point: number) => (point < prefix ? point : point > oldEnd ? point + delta : newEnd);
  const start = Math.max(0, Math.min(newChars.length, map(range.start)));
  return {
    start,
    count: Math.max(0, Math.min(newChars.length, map(range.start + range.count)) - start)
  };
}

/** The editor uses stable block IDs internally, but readers locate a
 * paragraph by its position in the inspected document. */
export function wordParagraphLabel(blockId: string, blocks: readonly DocxBlock[]): string {
  const block = blocks.find((entry) => entry.blockId === blockId);
  if (
    block?.type === 'cell' &&
    block.table &&
    block.row !== undefined &&
    block.column !== undefined
  ) {
    const tableIndex = blocks
      .filter((entry) => entry.type === 'table')
      .findIndex((entry) => entry.blockId === block.table);
    return `表格 ${tableIndex + 1} 第 ${block.row + 1} 行第 ${block.column + 1} 列`;
  }
  const index = blocks
    .filter((block) => block.type === 'paragraph')
    .findIndex((block) => block.blockId === blockId);
  return index < 0 ? '段落' : `第 ${index + 1} 段`;
}

const RUN_FORMAT_FIELDS = [
  'bold',
  'italic',
  'underline',
  'underlineColor',
  'strike',
  'doubleStrike',
  'highlight',
  'shading',
  'characterBorder',
  'emphasisMark',
  'verticalAlign',
  'fontSizePt',
  'fontEa',
  'fontLatin',
  'textColor',
  'charSpacingPt',
  'characterScale',
  'outline',
  'shadow',
  'emboss',
  'imprint',
  'positionPt',
  'hidden',
  'kerningPt'
] as const;
export type WordFormatToggle = 'bold' | 'italic' | 'underline';

/** Read the entire selected range, including staged overlaps, instead of trusting its first run. */
export function wordSelectionStyle(
  block: DocxBlock,
  selection: WordTextRange,
  changes: WordFormatChange[]
): { format: TextFormat; mixed: Set<keyof TextFormat> } {
  const length = [...(block.text ?? '')].length;
  const start = Math.min(
    selection.count ? selection.start : Math.max(0, selection.start - 1),
    Math.max(0, length - 1)
  );
  const end = Math.min(length, start + Math.max(1, selection.count));
  const cuts = new Set([start, end]);
  let offset = 0;
  const runs = (block.runs ?? []).map((run) => {
    const from = offset;
    offset += [...run.text].length;
    if (from > start && from < end) cuts.add(from);
    if (offset > start && offset < end) cuts.add(offset);
    return { from, to: offset, format: run.format };
  });
  for (const change of changes) {
    if (change.start === undefined || change.count === undefined) continue;
    for (const point of [change.start, change.start + change.count])
      if (point > start && point < end) cuts.add(point);
  }
  const points = [...cuts].sort((a, b) => a - b).filter((point) => point < end);
  const mixed = new Set<keyof TextFormat>();
  let common: TextFormat | undefined;
  let runIndex = 0;
  const comparable = (key: keyof TextFormat, value: unknown) =>
    key === 'underline'
      ? // Compare by line style so single vs double reads as a mixed selection.
        (underlineStyle(value as TextFormat['underline']) ?? 'none')
      : [
            'bold',
            'italic',
            'strike',
            'characterBorder',
            'emphasisMark',
            'doubleStrike',
            'outline',
            'shadow',
            'emboss',
            'imprint',
            'hidden'
          ].includes(key)
        ? Boolean(value)
        : key === 'highlight' || key === 'shading'
          ? (value ?? 'none')
          : key === 'verticalAlign'
            ? (value ?? 'baseline')
            : (key === 'textColor' || key === 'underlineColor') && typeof value === 'string'
              ? value.toLowerCase()
              : value;
  for (const position of points.length ? points : [start]) {
    while (runs[runIndex] && runs[runIndex]!.to <= position) runIndex++;
    const run = runs[runIndex];
    const current = {
      ...(block.textBaseFormat ?? block.format),
      ...(run && run.from <= position ? run.format : {})
    };
    for (const change of changes)
      if (
        change.start === undefined ||
        change.count === undefined ||
        (position >= change.start && position < change.start + change.count)
      )
        applyWordFormatChange(current, change, block.textBaseFormat ?? {});
    if (!common) {
      common = current;
      continue;
    }
    for (const key of RUN_FORMAT_FIELDS)
      if (comparable(key, common[key]) !== comparable(key, current[key])) mixed.add(key);
  }
  const format = { ...common };
  for (const key of mixed) delete format[key];
  return { format, mixed };
}

function textRange(element: HTMLElement): WordTextRange | undefined {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) return;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(element);
  prefix.setEnd(range.startContainer, range.startOffset);
  return { start: [...prefix.toString()].length, count: [...range.toString()].length };
}

export function restoreWordRange(element: HTMLElement, selected: WordTextRange) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  let cursor = 0;
  const range = document.createRange();
  if (!nodes.length && selected.start === 0 && selected.count === 0) {
    range.selectNodeContents(element);
    range.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return;
  }
  let started = false;
  for (const node of nodes) {
    const length = [...node.data].length;
    if (!started && cursor + length >= selected.start) {
      range.setStart(
        node,
        [...node.data].slice(0, Math.max(0, selected.start - cursor)).join('').length
      );
      started = true;
    }
    if (started && cursor + length >= selected.start + selected.count) {
      range.setEnd(
        node,
        [...node.data].slice(0, selected.start + selected.count - cursor).join('').length
      );
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return;
    }
    cursor += length;
  }
}

/** Editable text uses DOM text nodes only. Imported HTML is never persisted. */
export function OfficeWordText(
  props: Parameters<typeof EditableOfficeWordText>[0] & {
    renderImage?: (image: WordImage, index: number) => ReactNode;
    segmentValues?: string[];
    onSegmentChange?: (index: number, text: string, caret?: WordTextRange) => void;
  }
) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (props.block.ruby?.length)
    return (
      <div
        role="group"
        aria-label={props.label}
        className={props.className}
        style={props.style}
        tabIndex={0}
        onFocus={(event) => props.onFocus(event.currentTarget)}
      >
        <OfficeWordContent block={props.block} renderImage={props.renderImage} />
      </div>
    );
  if (
    props.block.images?.length &&
    props.block.editable === true &&
    props.onSegmentChange &&
    props.block.textSegments?.length === props.block.images.length + 1
  )
    return <MixedOfficeWordText {...props} />;
  if (props.block.images?.length || props.block.shapes?.length || props.block.textBoxes?.length)
    return (
      <div
        role="group"
        aria-label={props.label}
        className={props.className}
        style={props.style}
        tabIndex={0}
        onFocus={(event) => props.onFocus(event.currentTarget)}
      >
        <OfficeWordContent block={props.block} renderImage={props.renderImage} />
        {props.block.text ? (
          <StatusNotice as="small" tone="info" className="office-word-object-notice">
            {interfaceCopy('含图片、形状或文本框的段落暂为只读，原件内容已保留。')}
          </StatusNotice>
        ) : null}
      </div>
    );
  return <EditableOfficeWordText {...props} />;
}

function MixedOfficeWordText(props: Parameters<typeof OfficeWordText>[0]) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const group = useRef<HTMLDivElement>(null);
  const original = props.block.textSegments!;
  const values = original.map((text, index) => props.segmentValues?.[index] ?? text);
  let sourceOffset = 0,
    draftOffset = 0;
  return (
    <div
      ref={group}
      role="group"
      aria-label={props.label}
      className={props.className}
      style={props.style}
    >
      {original.map((text, index) => {
        const start = sourceOffset,
          end = start + [...text].length,
          draftStart = draftOffset;
        sourceOffset = end;
        draftOffset += [...values[index]!].length;
        let offset = 0;
        const runs = (props.block.runs ?? []).flatMap((run) => {
          const chars = [...run.text],
            from = Math.max(0, start - offset),
            to = Math.min(chars.length, end - offset);
          offset += chars.length;
          return from < to ? [{ ...run, text: chars.slice(from, to).join('') }] : [];
        });
        const side =
          index === 0
            ? '图片前文字'
            : original.length === 2
              ? '图片后文字'
              : `第 ${index} 张图片后文字`;
        return (
          <span key={index}>
            <EditableOfficeWordText
              {...props}
              inline
              textStart={draftStart}
              label={`${props.label} · ${side}`}
              className="office-word-text-segment"
              style={{}}
              block={{ ...props.block, text, runs }}
              value={values[index]!}
              onSplit={undefined}
              runChanges={props.runChanges?.map((change) =>
                change.start === undefined ? change : { ...change, start: change.start - start }
              )}
              highlightRange={
                props.highlightRange
                  ? { ...props.highlightRange, start: props.highlightRange.start - draftStart }
                  : undefined
              }
              onRange={(range) => props.onRange({ ...range, start: draftStart + range.start })}
              onFormat={(field, range) =>
                props.onFormat?.(field, { ...range, start: draftStart + range.start })
              }
              onChange={(value, caret) => props.onSegmentChange?.(index, value, caret)}
              onNavigate={(direction) => {
                const editors = [
                  ...(group.current?.querySelectorAll<HTMLElement>('[role="textbox"]') ?? [])
                ];
                const target = editors[index + (direction === 'next' ? 1 : -1)];
                if (!target) return props.onNavigate?.(direction) ?? false;
                target.focus();
                restoreWordRange(target, {
                  start: direction === 'next' ? 0 : [...(target.textContent ?? '')].length,
                  count: 0
                });
                return true;
              }}
            />
            {props.block.images?.[index] ? (
              <NonEditableInline className="office-word-inline-image">
                {props.renderImage?.(props.block.images[index]!, index)}
              </NonEditableInline>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}

function EditableOfficeWordText({
  block,
  label,
  value,
  className,
  style,
  disabled,
  onFocus,
  onChange,
  onRange,
  onNavigate,
  onSplit,
  onFormat,
  inline = false,
  textStart,
  runChanges = [],
  highlightRange
}: {
  block: DocxBlock;
  label: string;
  value: string;
  className: string;
  style: CSSProperties;
  disabled: boolean;
  onFocus: (element: HTMLElement) => void;
  onChange: (value: string, caret?: WordTextRange) => void;
  onRange: (range: WordTextRange) => void;
  onNavigate?: (direction: 'previous' | 'next') => boolean;
  onSplit?: (range: WordTextRange, text: string) => boolean;
  onFormat?: (field: WordFormatToggle, range: WordTextRange) => void;
  runChanges?: WordFormatChange[];
  highlightRange?: WordTextRange;
  inline?: boolean;
  textStart?: number;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  // w:noProof (忽略拼写检查) turns off the browser's spelling underlines. The
  // block's effective format is what the toolbar reports, so its noProof flag
  // drives the single spell-check state a contenteditable host can hold.
  const noProof = Boolean(block.format?.noProof);
  const ref = useRef<HTMLElement>(null);
  const composing = useRef(false);
  const [compositionRevision, setCompositionRevision] = useState(0);
  const previousFormatting = useRef<string | undefined>(undefined);
  useEffect(() => {
    const report = () => {
      const selected = ref.current && textRange(ref.current);
      if (selected) onRange(selected);
    };
    document.addEventListener('selectionchange', report);
    return () => document.removeEventListener('selectionchange', report);
  }, [onRange]);
  const signature = JSON.stringify([
    value,
    block.format,
    block.textBaseFormat,
    block.runs,
    runChanges,
    highlightRange
  ]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || composing.current) return;
    // Preserve the browser's active composition and caret while typing.
    const formatting = JSON.stringify([
      block.format,
      block.textBaseFormat,
      block.runs,
      runChanges,
      highlightRange
    ]);
    const formattingChanged = previousFormatting.current !== formatting;
    previousFormatting.current = formatting;
    if (element.textContent === value && value !== block.text && !formattingChanged) {
      // Native edits can split or remove scaled wrappers. Rebuild just those runs
      // after input, retaining the live text, styling and scalar selection.
      const selected = textRange(element);
      const cleanups = [...element.querySelectorAll<HTMLElement>('[data-word-scale-run]')].map(
        (run) => layoutWordScale(run, run.textContent ?? '', Number(run.dataset.wordScaleRun))
      );
      if (selected && cleanups.length) restoreWordRange(element, selected);
      return () => {
        for (const cleanup of cleanups) cleanup?.();
      };
    }
    const nativeRange = textRange(element);
    const selected =
      nativeRange && element.textContent !== value
        ? wordRangeAfterTextChange(element.textContent ?? '', value, nativeRange)
        : nativeRange;
    const runs =
      value === block.text && block.runs?.length ? block.runs : [{ text: value, format: {} }];
    let offset = 0;
    const fragment = document.createDocumentFragment();
    const scales: Array<{ element: HTMLElement; text: string; percent: number }> = [];
    for (const run of runs) {
      const characters = [...run.text];
      const cuts = new Set([0, characters.length]);
      for (const change of runChanges) {
        if (change.start !== undefined && change.count !== undefined) {
          cuts.add(Math.max(0, Math.min(characters.length, change.start - offset)));
          cuts.add(Math.max(0, Math.min(characters.length, change.start + change.count - offset)));
        }
      }
      if (highlightRange) {
        cuts.add(Math.max(0, Math.min(characters.length, highlightRange.start - offset)));
        cuts.add(
          Math.max(
            0,
            Math.min(characters.length, highlightRange.start + highlightRange.count - offset)
          )
        );
      }
      const points = [...cuts].sort((a, b) => a - b);
      for (let i = 0; i < points.length - 1; i++) {
        const start = points[i]!;
        const end = points[i + 1]!;
        const format = { ...(block.textBaseFormat ?? block.format), ...run.format };
        for (const change of runChanges) {
          if (
            change.start === undefined ||
            change.count === undefined ||
            (start + offset >= change.start && end + offset <= change.start + change.count)
          )
            applyWordFormatChange(format, change, block.textBaseFormat ?? {});
        }
        const span = document.createElement('span');
        span.textContent = characters.slice(start, end).join('');
        if (run.link) {
          span.classList.add('office-word-hyperlink');
          span.title = `${run.link} · Ctrl/⌘+K 编辑链接`;
          // Internal #bookmark links jump to their target on click.
          span.dataset.wordAnchor = run.link;
        }
        if (
          highlightRange &&
          start + offset >= highlightRange.start &&
          end + offset <= highlightRange.start + highlightRange.count
        )
          span.classList.add('office-word-reference-highlight');
        const css = wordTextStyle(format);
        for (const [key, value] of Object.entries(css))
          if (value !== undefined)
            span.style.setProperty(
              key.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`),
              String(value)
            );
        fragment.append(span);
        if (format.characterScale && format.characterScale !== 100) {
          span.dataset.wordScaleRun = String(format.characterScale);
          scales.push({
            element: span,
            text: span.textContent ?? '',
            percent: format.characterScale
          });
        }
      }
      offset += characters.length;
    }
    element.replaceChildren(fragment);
    const cleanups = scales.map(({ element, text, percent }) =>
      layoutWordScale(element, text, percent)
    );
    if (selected) restoreWordRange(element, selected);
    return () => {
      for (const cleanup of cleanups) cleanup?.();
    };
  }, [signature, block.text, compositionRevision]);
  const insertText = (text: string) => {
    const element = ref.current;
    const selection = window.getSelection();
    if (!element || !selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!element.contains(range.commonAncestorContainer)) return;
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    onChange(element.textContent ?? '', textRange(element));
  };
  const reportRange = () => {
    if (!ref.current) return;
    const selected = textRange(ref.current);
    if (selected) onRange(selected);
  };
  const selectionLeavesEditor = () => {
    const selection = window.getSelection();
    if (!inline || !ref.current || !selection?.rangeCount) return false;
    const range = selection.getRangeAt(0);
    return (
      !range.collapsed &&
      (!ref.current.contains(range.startContainer) || !ref.current.contains(range.endContainer))
    );
  };
  return (
    <EditableText
      inline={inline}
      disabled={disabled}
      ref={(node) => {
        ref.current = node;
      }}
      data-office-text-start={textStart}
      role="textbox"
      aria-multiline="true"
      aria-label={interfaceCopy('编辑{{v0}}', { v0: label })}
      aria-disabled={disabled}
      // w:noProof (忽略拼写检查) turns off the browser's spelling underlines. A
      // contenteditable host has one spell-check state, so only a paragraph whose
      // runs are all marked noProof turns it off; a partial mark keeps checking.
      spellCheck={noProof ? false : undefined}
      className={className}
      style={style}
      tabIndex={disabled ? -1 : 0}
      onFocus={(event) => onFocus(event.currentTarget)}
      onInput={(event) =>
        onChange(event.currentTarget.textContent ?? '', textRange(event.currentTarget))
      }
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
        setCompositionRevision((revision) => revision + 1);
      }}
      onBeforeInput={(event) => {
        if (selectionLeavesEditor()) event.preventDefault();
      }}
      onCut={(event) => {
        if (selectionLeavesEditor()) event.preventDefault();
      }}
      onDrop={(event) => event.preventDefault()}
      onMouseUp={reportRange}
      onKeyUp={reportRange}
      onKeyDown={(event) => {
        if (
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          !event.shiftKey &&
          !event.nativeEvent.isComposing &&
          ['b', 'i', 'u'].includes(event.key.toLowerCase())
        ) {
          event.preventDefault();
          const selected = ref.current && textRange(ref.current);
          if (!disabled && selected && !selectionLeavesEditor())
            onFormat?.(
              ({ b: 'bold', i: 'italic', u: 'underline' } as const)[
                event.key.toLowerCase() as 'b' | 'i' | 'u'
              ],
              selected
            );
          return;
        }
        if (['Backspace', 'Delete'].includes(event.key) && selectionLeavesEditor()) {
          event.preventDefault();
          return;
        }
        if (
          !event.nativeEvent.isComposing &&
          ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
        ) {
          const selected = ref.current && textRange(ref.current);
          const length = [...(ref.current?.textContent ?? '')].length;
          if (selected?.count === 0) {
            const previous = ['ArrowLeft', 'ArrowUp'].includes(event.key) && selected.start === 0;
            const next =
              ['ArrowRight', 'ArrowDown'].includes(event.key) && selected.start === length;
            if ((previous && onNavigate?.('previous')) || (next && onNavigate?.('next'))) {
              event.preventDefault();
              return;
            }
          }
        }
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (event.shiftKey) {
            insertText('\n');
            return;
          }
          const element = ref.current;
          const selected = element && textRange(element);
          if (element && selected && onSplit?.(selected, element.textContent ?? '')) return;
          insertText('\n');
        }
      }}
      onPaste={(event) => {
        event.preventDefault();
        insertText(event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n'));
      }}
    />
  );
}
