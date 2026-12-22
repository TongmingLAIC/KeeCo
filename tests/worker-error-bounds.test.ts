import { describe, expect, it } from 'vitest';
import { boundedWorkerError } from '../packages/plugins/src/modules/knowledge-subscription/engine/worker-error.mjs';

describe('boundedWorkerError', () => {
  it('keeps a short error', () => {
    expect(boundedWorkerError('读取失败')).toBe('读取失败');
  });

  it('does not leave a lone surrogate when the limit splits an emoji', () => {
    expect(boundedWorkerError(`${'a'.repeat(239)}😀`)).toBe('a'.repeat(239));
  });
});
