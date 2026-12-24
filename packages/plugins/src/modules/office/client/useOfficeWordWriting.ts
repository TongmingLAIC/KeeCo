import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DocxBlock } from '@keeco/shared/api/types/office';

/** Text one block gains in a revision, in Unicode scalars. */
export type WordWritingStep = { blockId: string; from: number; to: number };
export type WordWritingCursor = { step: number; visible: number };

interface Writing {
  version: number;
  blocks: readonly DocxBlock[];
  /** Text on screen, by block, when this revision arrived. */
  shown: ReadonlyMap<string, string>;
  steps: readonly WordWritingStep[];
  cursor?: WordWritingCursor | undefined;
  caretId?: string | undefined;
  arrivedAt: number;
}

const SLOWEST_SCALARS_PER_SECOND = 40;
const SHORTEST_MS = 160;
const LONGEST_MS = 1_200;
const PAINT_INTERVAL_MS = 32;

const length = (text: string) => [...text].length;

/** Blocks that gain text over what is on screen, in reading order. A rewrite is not typed. */
export function officeWordWritingSteps(
  shown: ReadonlyMap<string, string>,
  blocks: readonly DocxBlock[]
): WordWritingStep[] {
  return blocks.flatMap((block) => {
    if (block.type === 'table' || block.images?.length || !block.text) return [];
    const before = shown.get(block.blockId) ?? '';
    if (!block.text.startsWith(before)) return [];
    const from = length(before);
    const to = length(block.text);
    return to > from ? [{ blockId: block.blockId, from, to }] : [];
  });
}

/** The revision as written up to the cursor: text ahead of it keeps what was on
 * screen, and blocks first seen in this revision wait until the cursor reaches them. */
export function officeWordWritingBlocks(
  blocks: readonly DocxBlock[],
  shown: ReadonlyMap<string, string>,
  steps: readonly WordWritingStep[],
  cursor: WordWritingCursor | undefined
): readonly DocxBlock[] {
  const current = cursor && steps[cursor.step];
  if (!cursor || !current) return blocks;
  const stepOf = new Map(steps.map((step, index) => [step.blockId, index]));
  const cursorAt = blocks.findIndex((block) => block.blockId === current.blockId);
  const tables = new Map(
    blocks.filter((block) => block.type === 'table').map((block) => [block.blockId, block])
  );
  const rootTable = (id: string | undefined) => {
    for (let depth = 0; id && depth < 32; depth++) {
      const parent = tables.get(id)?.parentTable;
      if (!parent) break;
      id = parent;
    }
    return id;
  };
  const waiting = (block: DocxBlock, index: number) => {
    const step = stepOf.get(block.blockId);
    return (
      !shown.has(block.blockId) && (step === undefined ? index > cursorAt : step > cursor.step)
    );
  };
  // Table IDs are positional, so a table is new only when every cell in it is.
  const started = new Set<string | undefined>();
  blocks.forEach((block, index) => {
    if (block.type === 'cell' && !waiting(block, index)) started.add(rootTable(block.table));
  });
  return blocks.flatMap((block, index) => {
    if (block.type === 'table') return started.has(rootTable(block.blockId)) ? [block] : [];
    if (waiting(block, index)) {
      return block.type === 'cell' && started.has(rootTable(block.table))
        ? [officeWordVisibleText(block, 0)]
        : [];
    }
    const step = stepOf.get(block.blockId);
    if (step === undefined || step < cursor.step) return [block];
    return [
      officeWordVisibleText(block, step === cursor.step ? cursor.visible : steps[step]!.from)
    ];
  });
}

function cursorAfter(steps: readonly WordWritingStep[], written: number): WordWritingCursor {
  let remaining = written;
  for (const [index, step] of steps.entries()) {
    const size = step.to - step.from;
    if (remaining < size || index === steps.length - 1)
      return { step: index, visible: step.from + Math.min(size, remaining) };
    remaining -= size;
  }
  return { step: 0, visible: 0 };
}

/** Write each committed revision out in reading order instead of showing it at once.
 * The pace follows the interval between revisions, so text keeps arriving while
 * the next one is prepared, and is bounded independently of model latency. */
export function useOfficeWordWriting(
  blocks: readonly DocxBlock[],
  version: number,
  live: boolean,
  following: boolean
) {
  const writing = useRef<Writing | undefined>(undefined);
  const [frame, setFrame] = useState<Writing>();
  useLayoutEffect(() => {
    if (!live) {
      writing.current = undefined;
      return;
    }
    const base = writing.current;
    if (base?.version === version) {
      if (base.cursor) {
        writing.current = { ...base, cursor: undefined, caretId: base.steps.at(-1)?.blockId };
        setFrame(writing.current);
      }
      return;
    }
    const arrivedAt = performance.now();
    const shown = new Map(
      (base
        ? officeWordWritingBlocks(base.blocks, base.shown, base.steps, base.cursor)
        : blocks
      ).map((block) => [block.blockId, block.text ?? ''])
    );
    const steps =
      base && following && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ? officeWordWritingSteps(shown, blocks)
        : [];
    const paragraphs = blocks.filter((block) => block.type !== 'table');
    const caretId = (
      paragraphs.findLast((block) => shown.get(block.blockId) !== (block.text ?? '')) ??
      paragraphs.find((block) => block.blockId === base?.caretId) ??
      paragraphs.at(-1)
    )?.blockId;
    const next: Writing = { version, blocks, shown, steps, caretId, arrivedAt };
    const total = steps.reduce((sum, step) => sum + step.to - step.from, 0);
    if (!total) {
      writing.current = next;
      setFrame(next);
      return;
    }
    const untilNext = Math.min(LONGEST_MS, Math.max(400, (arrivedAt - base!.arrivedAt) * 0.85));
    const duration = Math.max(
      SHORTEST_MS,
      Math.min((total * 1000) / SLOWEST_SCALARS_PER_SECOND, untilNext)
    );
    // Large saves arrive together. Reveal whole paragraphs without replaying every keystroke.
    const grouped = total > 240 && steps.length > 1;
    const paint = (written: number) => {
      const cursor = written < total ? cursorAfter(steps, written) : undefined;
      if (cursor && grouped) {
        cursor.visible = steps[cursor.step]!.to;
        if (writing.current?.version === version && writing.current.cursor?.step === cursor.step)
          return;
      }
      writing.current = {
        ...next,
        cursor,
        caretId: cursor ? steps[cursor.step]!.blockId : steps.at(-1)!.blockId
      };
      setFrame(writing.current);
    };
    paint(1);
    let tick = 0;
    let lastPaint = arrivedAt;
    const reveal = (now: number) => {
      const elapsed = now - arrivedAt;
      if (elapsed >= duration) {
        paint(total);
        return;
      }
      if (now - lastPaint >= (grouped ? 80 : PAINT_INTERVAL_MS)) {
        paint(Math.max(1, Math.floor((total * elapsed) / duration)));
        lastPaint = now;
      }
      tick = requestAnimationFrame(reveal);
    };
    tick = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(tick);
  }, [blocks, version, live, following]);
  return useMemo(
    () =>
      live && frame?.version === version
        ? {
            blocks: officeWordWritingBlocks(frame.blocks, frame.shown, frame.steps, frame.cursor),
            caretId: frame.caretId
          }
        : undefined,
    [live, frame, version]
  );
}

export function officeWordVisibleText(block: DocxBlock, count?: number): DocxBlock {
  if (count === undefined || !block.text) return block;
  let remaining = count;
  const runs = block.runs?.flatMap((run) => {
    if (remaining <= 0) return [];
    const points = [...run.text];
    const text = points.slice(0, remaining).join('');
    remaining -= points.length;
    return [{ ...run, text }];
  });
  return { ...block, text: [...block.text].slice(0, count).join(''), ...(runs ? { runs } : {}) };
}
