import { expect, it } from 'vitest';
import { activityText } from '../packages/plugins/src/modules/sessions/service/src/activity-text.js';

const emoji = '\u{1F600}';

it('does not store a lone surrogate when an activity title cuts an emoji', () => {
  const clipped = activityText(`${emoji}x`, 2);
  expect(clipped).toBe('…');
  expect(clipped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

it('keeps a complete emoji when the cut falls after the pair', () => {
  expect(activityText(`${emoji}${emoji}`, 3)).toBe(`${emoji}…`);
});

it('still collapses control bytes and clips plain text', () => {
  expect(activityText('hello\nworld', 6)).toBe('hello…');
  expect(activityText('  ')).toBeUndefined();
});
