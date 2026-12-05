import { expect, it } from 'vitest';
import {
  MAX_POLL_RETRY_DELAY_MS,
  computePollRetryDelayMs,
  parseRetryAfterMs
} from '../packages/model-adapters/src/omniroute/video/poll-retry.js';

const now = Date.parse('2026-12-04T00:00:00.000Z');

it('caps a far Retry-After and a huge delta at the poll delay limit', () => {
  expect(parseRetryAfterMs('Fri, 04 Dec 2027 00:00:00 GMT', now)).toBeGreaterThan(
    MAX_POLL_RETRY_DELAY_MS
  );
  expect(computePollRetryDelayMs(1_000, 1, parseRetryAfterMs('86400', now))).toBe(
    MAX_POLL_RETRY_DELAY_MS
  );
  expect(
    computePollRetryDelayMs(1_000, 1, parseRetryAfterMs('Fri, 04 Dec 2027 00:00:00 GMT', now))
  ).toBe(MAX_POLL_RETRY_DELAY_MS);
});

it('still honors a short Retry-After over the base interval', () => {
  expect(computePollRetryDelayMs(1_000, 1, 5_000)).toBe(5_000);
});
