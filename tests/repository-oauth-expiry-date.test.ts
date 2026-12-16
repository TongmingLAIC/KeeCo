import { expect, it } from 'vitest';
import {
  repositoryOAuthExpiryMs,
  UnrepresentableTokenLifetime
} from '../packages/repository-hosting/src/oauth-expiry.js';

const now = 1_700_000_000_000;

it('records a normal repository token lifetime', () => {
  expect(repositoryOAuthExpiryMs(3600, now)).toBe(now + 3_600_000);
});

it('leaves a non-integer lifetime unset', () => {
  expect(repositoryOAuthExpiryMs(1.5, now)).toBeUndefined();
  expect(repositoryOAuthExpiryMs(undefined, now)).toBeUndefined();
});

it('rejects a lifetime that would be stored as a date that never expires', () => {
  expect(() => repositoryOAuthExpiryMs(Number.MAX_SAFE_INTEGER, now)).toThrow(
    UnrepresentableTokenLifetime
  );
});
