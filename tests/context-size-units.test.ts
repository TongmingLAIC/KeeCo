import { expect, it } from 'vitest';
import { formatContextBytes } from '../src/client/app/session/context-bytes.js';

it('shows a small context reduction in bytes instead of 1 KB', () => {
  expect(formatContextBytes(300)).toBe('300 B');
  expect(formatContextBytes(100)).toBe('100 B');
  expect(formatContextBytes(2048)).toBe('2 KB');
});

it('rolls a rounded 1024 KB context size into megabytes', () => {
  expect(formatContextBytes(1_048_064)).toBe('1.0 MB');
});
