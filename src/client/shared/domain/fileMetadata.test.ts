import { expect, it } from 'vitest';
import { formatFileSize } from './fileMetadata';

it('keeps whole bytes and one decimal for larger files', () => {
  expect(formatFileSize(12)).toBe('12 B');
  expect(formatFileSize(2048)).toBe('2.0 KB');
  expect(formatFileSize(3 * 1024 * 1024)).toBe('3.0 MB');
});

it('rolls a rounded 1024.0 KB label into megabytes', () => {
  expect(formatFileSize(1_048_525)).toBe('1.0 MB');
});
