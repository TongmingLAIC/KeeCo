import { describe, expect, it } from 'vitest';
import { formatByteCount } from '../packages/plugins/src/modules/tenant-console/client/pages/tenant/trace-byte-count.js';

describe('formatByteCount', () => {
  it('keeps ordinary sizes in their unit', () => {
    expect(formatByteCount(300)).toBe('300 B');
    expect(formatByteCount(2048)).toBe('2.0 KiB');
    expect(formatByteCount(512 * 1024 * 1024)).toBe('512.0 MiB');
    expect(formatByteCount(Number.NaN)).toBe('—');
  });

  it('rolls a rounded 1024 label into the next unit', () => {
    expect(formatByteCount(1_048_525)).toBe('1.0 MiB');
    expect(formatByteCount(1_073_741_823)).toBe('1.0 GiB');
  });
});
