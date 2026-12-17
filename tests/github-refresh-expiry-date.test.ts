import { expect, it } from 'vitest';
import { githubRefreshExpiryMs } from '../packages/plugins/src/modules/github/token-expiry.js';

const now = 1_700_000_000_000;

it('records a normal GitHub refresh lifetime', () => {
  expect(githubRefreshExpiryMs(86_400, now)).toBe(now + 86_400_000);
});

it('leaves an omitted lifetime unset', () => {
  expect(githubRefreshExpiryMs(undefined, now)).toBeUndefined();
  expect(githubRefreshExpiryMs(0, now)).toBeUndefined();
});

it('rejects a lifetime that would be stored as a date that never expires', () => {
  expect(() => githubRefreshExpiryMs(Number.MAX_SAFE_INTEGER, now)).toThrow(/刷新有效期无效/);
});
