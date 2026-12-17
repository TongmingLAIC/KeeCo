import { describe, expect, it } from 'vitest';
import { boundedWorkContent } from '../packages/plugins/src/modules/work-management/work-content.ts';

describe('boundedWorkContent', () => {
  it('keeps short content', () => {
    expect(boundedWorkContent('季度复盘')).toBe('季度复盘');
  });

  it('does not leave a lone surrogate when the limit splits an emoji', () => {
    const text = `${'a'.repeat(15_999)}😀`;
    expect(boundedWorkContent(text)).toBe('a'.repeat(15_999));
  });
});
