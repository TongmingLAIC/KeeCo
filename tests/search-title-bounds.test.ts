import { describe, expect, it } from 'vitest';
import { boundedSearchTitle } from '../packages/plugins/src/modules/websearch/service/src/search-title.js';

describe('boundedSearchTitle', () => {
  it('keeps a short title', () => {
    expect(boundedSearchTitle('季度复盘')).toBe('季度复盘');
  });

  it('does not leave a lone surrogate when the limit splits an emoji', () => {
    const title = `${'a'.repeat(8191)}😀`;
    const bounded = boundedSearchTitle(title);
    expect(bounded).toBe('a'.repeat(8191));
    expect(bounded.charCodeAt(bounded.length - 1)).toBe('a'.charCodeAt(0));
  });
});
