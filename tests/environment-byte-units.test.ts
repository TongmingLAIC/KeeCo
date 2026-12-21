import { describe, expect, it } from 'vitest';
import { formatEnvironmentBytes } from '../packages/plugins/src/modules/projects/client/workspace/environment-bytes.js';

describe('formatEnvironmentBytes', () => {
  it('keeps ordinary sizes', () => {
    expect(formatEnvironmentBytes(300)).toBe('300 B');
    expect(formatEnvironmentBytes(2048)).toBe('2.0 KB');
    expect(formatEnvironmentBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  });

  it('rolls a rounded 1024 label into the next unit', () => {
    expect(formatEnvironmentBytes(1_048_525)).toBe('1.0 MB');
    expect(formatEnvironmentBytes(1_073_741_823)).toBe('1.0 GB');
  });
});
