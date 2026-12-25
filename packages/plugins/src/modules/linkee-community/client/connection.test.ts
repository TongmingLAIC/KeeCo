import { expect, it } from 'vitest';
import type { LinkeeCommunityStatus as CommunityStatus } from '@keeco/contracts';
import { communityPollInterval, type Connection } from './connection';

const pending: CommunityStatus = {
  enabled: true,
  authorization: { state: 'unchecked' },
  settingsUrl: 'https://ops.example.test/admin/publish/tokens',
  authorizationRequest: {
    url: 'https://ops.example.test/admin/publish/tokens?keeco=request_' + 'a'.repeat(64),
    expiresAt: new Date(Date.now() + 600_000).toISOString()
  },
  authorizationNotice: null,
  reconnectRequired: false,
  account: null,
  expiresAt: null,
  credentialStorage: true,
  attribution: 'KeeCo用户<subject-one>'
};

it('follows a pending authorization in both modes and stops once it completes or lapses', () => {
  expect(communityPollInterval(pending, 'installed')).toBe(3000);
  expect(communityPollInterval(pending, 'use')).toBe(3000);
  const lapsed = {
    ...pending,
    authorizationRequest: {
      ...pending.authorizationRequest!,
      expiresAt: new Date(Date.now() - 1000).toISOString()
    }
  };
  expect(communityPollInterval(lapsed, 'installed')).toBe(false);
  expect(communityPollInterval(lapsed, 'use')).toBe(false);
  const connected: Connection = {
    ...pending,
    authorizationRequest: null,
    account: { id: 'user-one', username: '林一' },
    authorization: { state: 'verified', canPublish: false, scopes: [] }
  };
  expect(communityPollInterval(connected, 'installed')).toBe(false);
  expect(communityPollInterval(connected, 'use')).toBe(60000);
  expect(communityPollInterval(undefined, 'installed')).toBe(false);
});
