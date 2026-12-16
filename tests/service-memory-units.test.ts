import { expect, it } from 'vitest';
import { formatServiceBytes } from '../packages/plugins/src/modules/platform-console/client/pages/ops/services/service-bytes.js';

it('shows memory just under 1 GB as 1 GB', () => {
  expect(formatServiceBytes(1_073_741_823)).toBe('1 GB');
});

it('keeps smaller memory in whole megabytes', () => {
  expect(formatServiceBytes(500 * 1_048_576)).toBe('500 MB');
  expect(formatServiceBytes(0)).toBe('—');
});
