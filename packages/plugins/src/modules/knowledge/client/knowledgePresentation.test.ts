import { expect, it } from 'vitest';
import { formatBytes } from './knowledgePresentation';

it('rolls a rounded 1024.0 KB knowledge file into megabytes', () => {
  expect(formatBytes(12)).toBe('12 B');
  expect(formatBytes(2048)).toBe('2.0 KB');
  expect(formatBytes(1_048_525)).toBe('1.0 MB');
});
