import { expect, it } from 'vitest';
import { wordTextStyle } from '../../packages/plugins/src/modules/office/client/OfficeWordStyle';

it('draws every underline style on the same lowered repeatable baseline', () => {
  const styles = [
    'single',
    'double',
    'thick',
    'dotted',
    'dashed',
    'dotDash',
    'dotDotDash',
    'wave'
  ] as const;
  const rendered = styles.map((underline) => wordTextStyle({ underline }));
  expect(rendered.every((style) => style.textUnderlineOffset === '3px')).toBe(true);
  expect(
    [0, 1, 2, 3, 4, 7].every((index) => rendered[index]!.textDecorationLine === 'underline')
  ).toBe(true);
  expect([0, 1, 2, 3, 4, 7].every((index) => rendered[index]!.paddingBottom === undefined)).toBe(
    true
  );
  expect(rendered[6]!.backgroundPosition).toBe('left 100%');
  expect(rendered[6]!.paddingBottom).toBe('3px');
  expect(rendered[7]!.textDecorationStyle).toBe('wavy');

  const struck = wordTextStyle({ underline: 'dotDash', strike: true });
  expect(struck.textDecorationLine).toBe('line-through');
  expect(struck.textDecorationStyle).toBeUndefined();
});
