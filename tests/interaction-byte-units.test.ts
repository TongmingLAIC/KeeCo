import { expect, it } from 'vitest';
import { formatInteractionBytes } from '../packages/plugins/src/modules/interactions/client/session/interaction-bytes.js';

it('rolls a rounded 1024.0 KB transfer into megabytes', () => {
  expect(formatInteractionBytes(12)).toBe('12 B');
  expect(formatInteractionBytes(2048)).toBe('2.0 KB');
  expect(formatInteractionBytes(1_048_525)).toBe('1.0 MB');
});
