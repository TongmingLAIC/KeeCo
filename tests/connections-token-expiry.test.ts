import { expect, it } from 'vitest';
import { authResultOf } from '../packages/connections/src/auth/common.js';

const attempt = { requestedScopes: ['read'] };
const now = new Date('2026-11-30T00:00:00.000Z');

it('records a positive integer token lifetime', () => {
  expect(authResultOf(attempt, { access_token: 'canonical', expires_in: 60 }, now)).toMatchObject({
    kind: 'completed',
    grantedScopes: ['read'],
    expiresAt: '2026-11-30T00:01:00.000Z'
  });
});

it('keeps an omitted lifetime unset', () => {
  expect(authResultOf(attempt, { access_token: 'canonical' }, now)).toMatchObject({
    expiresAt: null
  });
});

it('records a digit-string token lifetime', () => {
  expect(authResultOf(attempt, { access_token: 'canonical', expires_in: '60' }, now)).toMatchObject(
    { kind: 'completed', expiresAt: '2026-11-30T00:01:00.000Z' }
  );
});

it.each([
  0,
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  9_000_000_000_000,
  Number.MAX_SAFE_INTEGER,
  null,
  '',
  '3e3',
  '3600.5',
  ' 3600 ',
  '+3600',
  'invalid',
  false,
  {}
])('rejects a token lifetime of %s before completion', (expiresIn) => {
  expect(() =>
    authResultOf(attempt, { access_token: 'canonical', expires_in: expiresIn }, now)
  ).toThrow(expect.objectContaining({ code: 'token_exchange_invalid' }));
});
