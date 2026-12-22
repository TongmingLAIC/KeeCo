import { describe, expect, it } from 'vitest';
import { boundedCatalogText } from '../packages/execution-plane/src/harness/catalog-text.js';

describe('boundedCatalogText', () => {
  it('keeps a short catalog label', () => {
    expect(boundedCatalogText('季度复盘', 160)).toBe('季度复盘');
  });

  it('does not leave a lone surrogate when the limit splits an emoji', () => {
    expect(boundedCatalogText(`${'a'.repeat(159)}😀`, 160)).toBe('a'.repeat(159));
    expect(boundedCatalogText(`${'a'.repeat(219)}😀`, 220)).toBe('a'.repeat(219));
  });
});
