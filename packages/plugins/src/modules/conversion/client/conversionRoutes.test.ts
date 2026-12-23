import { describe, expect, it } from 'vitest';
import { conversionCreatePath, conversionSessionPath } from './conversionRoutes';

describe('conversionRoutes', () => {
  it('keeps only purpose and collaboration identity in the URL', () => {
    expect(conversionCreatePath()).toBe('/?purpose=conversion');
    expect(conversionSessionPath('collab-1')).toBe('/?purpose=conversion&cid=collab-1');
    expect(conversionSessionPath('collab-1')).not.toContain('kind');
  });
});
