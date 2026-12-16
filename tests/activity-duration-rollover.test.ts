import { expect, it } from 'vitest';
import { activityDurationText } from '../src/client/app/pages/activity-duration.js';

it('keeps a duration under a rounded minute in seconds', () => {
  expect(activityDurationText('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:59.000Z')).toBe(
    '59.0s'
  );
});

it('rolls a rounded 60.0s collaboration duration into minutes', () => {
  expect(activityDurationText('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:59.950Z')).toBe(
    '1m00s'
  );
});
