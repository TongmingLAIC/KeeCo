import { expect, it } from 'vitest';
import type { DocxBlock } from '@keeco/shared/api/types/office';
import { officeWordWritingBlocks, officeWordWritingSteps } from './useOfficeWordWriting';

const paragraph = (blockId: string, text: string): DocxBlock => ({
  blockId,
  type: 'paragraph',
  text
});

it('writes a revision in reading order and holds back what the cursor has not reached', () => {
  const shown = new Map([
    ['h1', '一 概述'],
    ['p1', '本文'],
    ['h2', '二 设计'],
    ['p9', '旧结论']
  ]);
  const blocks: DocxBlock[] = [
    paragraph('h1', '一 概述'),
    paragraph('p1', '本文说明范围'),
    paragraph('p2', '新增一段'),
    { blockId: 'c1', type: 'cell', table: 't1', row: 0, column: 0, text: '表头' },
    { blockId: 't1', type: 'table', rows: 1, columns: 1 },
    paragraph('h2', '二 设计'),
    paragraph('p9', '改写后的结论')
  ];
  const steps = officeWordWritingSteps(shown, blocks);
  expect(steps).toEqual([
    { blockId: 'p1', from: 2, to: 6 },
    { blockId: 'p2', from: 0, to: 4 },
    { blockId: 'c1', from: 0, to: 2 }
  ]);
  const at = (step: number, visible: number) =>
    officeWordWritingBlocks(blocks, shown, steps, { step, visible }).map(
      (block) => `${block.blockId}:${block.text ?? ''}`
    );
  expect(at(0, 3)).toEqual(['h1:一 概述', 'p1:本文说', 'h2:二 设计', 'p9:改写后的结论']);
  expect(at(1, 2)).toEqual([
    'h1:一 概述',
    'p1:本文说明范围',
    'p2:新增',
    'h2:二 设计',
    'p9:改写后的结论'
  ]);
  expect(at(2, 1).slice(2, 5)).toEqual(['p2:新增一段', 'c1:表', 't1:']);
  expect(officeWordWritingBlocks(blocks, shown, steps, undefined)).toBe(blocks);
});
