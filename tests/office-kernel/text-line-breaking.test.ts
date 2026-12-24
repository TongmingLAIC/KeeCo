import { expect, test } from 'vitest';
import { wrapParagraph } from '../../packages/office-kernel/src/text/text-layout.js';

const wrap = (text: string, characters: number) =>
  wrapParagraph(
    { runs: [{ text, fontSizePt: 12 }], align: 'left', level: 0 } as never,
    characters * 12 * 1.333 + 1
  ).map((line) => line.join(''));

test.each([
  ['系统上线，按期完成。', 4, ['系统上', '线，按期', '完成。']],
  ['详见附件（第一份）', 5, ['详见附件', '（第一份）']],
  ['账物相符率提高至99%以上', 9, ['账物相符率提高至', '99%以上']]
])('breaks %s without splitting a number or stranding punctuation', (text, width, lines) => {
  expect(wrap(text, width)).toEqual(lines);
});
