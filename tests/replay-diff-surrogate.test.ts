import { expect, it } from 'vitest';
import { diffSummary } from '../packages/conversion/src/experience-candidate.js';

const emoji = '\u{1F600}';

it('does not leave a lone surrogate in a replay diff excerpt', () => {
  const observed = `${'a'.repeat(79)}${emoji}x`;
  const text = diffSummary('ok', observed);
  expect(text.endsWith('…')).toBe(true);
  expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  expect(text).toBe(`expected: ok / observed: ${'a'.repeat(79)}…`);
});
