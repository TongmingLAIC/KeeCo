import { expect, test } from 'vitest';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';

function list(numberType: string): DisplayList {
  return {
    slideId: 's',
    width: 400,
    height: 200,
    profile: 'high-fidelity-vector',
    coverage: { total: 1, rendered: 1, missing: [] },
    unsupportedVisuals: [],
    items: [
      {
        elementId: 'e',
        kind: 'shape',
        name: 'Shape',
        x: 0,
        y: 0,
        width: 400,
        height: 200,
        body: { anchor: 't', insetL: 8, insetT: 8, insetR: 8, insetB: 8, autofitScale: 1 },
        paragraphs: [
          {
            runs: [{ text: 'item', fontSizePt: 18 }],
            align: 'left',
            level: 0,
            bullet: { kind: 'number', numberType }
          }
        ]
      }
    ]
  };
}

test('the arabic systems render their suffix', () => {
  expect(renderSvg(list('arabicPeriod'))).toContain('>1. ');
  expect(renderSvg(list('arabicParenR'))).toContain('>1) ');
  expect(renderSvg(list('arabicParenBoth'))).toContain('>(1) ');
  expect(renderSvg(list('arabicPlain'))).toContain('>1 ');
});

test('alpha and roman systems honour their suffix', () => {
  expect(renderSvg(list('alphaLcParenBoth'))).toContain('>(a) ');
  expect(renderSvg(list('alphaLcParenR'))).toContain('>a) ');
  expect(renderSvg(list('alphaUcPeriod'))).toContain('>A. ');
  expect(renderSvg(list('romanLcPeriod'))).toContain('>i. ');
  expect(renderSvg(list('romanUcPeriod'))).toContain('>I. ');
});

test('a dash system wraps the number', () => {
  expect(renderSvg(list('arabicDash'))).toContain('>- 1 - ');
});
