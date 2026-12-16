import { expect, it } from 'vitest';
import { boundContextSummary } from '../packages/harness/src/runtime/summary-bound.js';

const emoji = '\u{1F600}';

it('does not commit a lone surrogate when a notice summary cuts an emoji', () => {
  const summary = `${emoji.repeat(60)}x`;
  const bounded = boundContextSummary(summary);
  expect(bounded.endsWith('…')).toBe(true);
  expect(bounded).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  expect(bounded.length).toBeLessThanOrEqual(120);
});

it('leaves a short summary unchanged', () => {
  expect(boundContextSummary('from → to')).toBe('from → to');
});
