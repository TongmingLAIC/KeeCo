import { describe, expect, it } from 'vitest';
import { modelTypeLabel } from './modelConfiguration';

describe('modelTypeLabel', () => {
  it('names the document modality instead of leaking its raw code', () => {
    expect(modelTypeLabel('document')).toBe('文档');
  });
});
