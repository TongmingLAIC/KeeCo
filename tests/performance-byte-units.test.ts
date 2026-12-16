import { expect, it } from 'vitest';
import { formatBytes } from '../src/client/app/shells/local-performance-bytes.js';

it('shows a measurement just under 1 GB as gigabytes', () => {
  expect(formatBytes(1024 ** 3 - 1)).toMatch(/ GB$/);
  expect(formatBytes(1024 ** 3 - 1)).not.toContain('1024');
});

it('keeps a smaller measurement in megabytes', () => {
  expect(formatBytes(512 * 1024 ** 2)).toContain('512');
  expect(formatBytes(512 * 1024 ** 2)).toMatch(/ MB$/);
  expect(formatBytes(null)).toBeNull();
});
