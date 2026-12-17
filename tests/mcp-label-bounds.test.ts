import { describe, expect, it } from 'vitest';
import { boundedMcpLabel } from '../packages/protocol-mcp/src/mcp-label.ts';

describe('boundedMcpLabel', () => {
  it('keeps a short label', () => {
    expect(boundedMcpLabel('keeco', 160)).toBe('keeco');
  });

  it('does not leave a lone surrogate when the limit splits an emoji', () => {
    expect(boundedMcpLabel(`${'a'.repeat(159)}😀`, 160)).toBe('a'.repeat(159));
    expect(boundedMcpLabel(`${'a'.repeat(63)}😀`, 64)).toBe('a'.repeat(63));
  });
});
