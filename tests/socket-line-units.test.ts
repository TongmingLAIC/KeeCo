import { expect, it } from 'vitest';
import { clipRealtimeLine } from '../src/client/app/model-services/realtime-line.js';

const emoji = '\u{1F600}';

it('keeps a short realtime line', () => {
  expect(clipRealtimeLine('ready')).toBe('ready');
});

it('does not leave a lone surrogate when a realtime line is shortened', () => {
  const text = clipRealtimeLine(`${'a'.repeat(8191)}${emoji}x`);
  expect(text.endsWith('…')).toBe(true);
  expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  expect(text).toBe(`${'a'.repeat(8191)}…`);
});
